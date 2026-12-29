import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp, mkput, g, run, mkrepo, mkbank } from '../../testkit.ts';

const put = mkput(0);
const pad = (n: number) => String(n).padStart(2, '0');
const tag = (dt: Date) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}`;

test('recent: window, open vs closed, archived, current project first, read-only', () => {
  const bank = mkbank(), repo = mkrepo('cur');
  const now = Date.now(), d1 = 864e5;
  const closedDt = new Date(now - 0.5 * d1);
  const openDt = new Date(now - 0.25 * d1);
  const archDt = new Date(now - 0.75 * d1);
  const oldDt = new Date(now - 10 * d1);
  put(bank, `work/cur/log/${tag(closedDt)}-in-window.md`, `---\nclosed: ${closedDt.toISOString()}\n---\nx\n`);
  put(bank, `work/cur/log/${tag(openDt)}-newer-open.md`, 'x\n');
  put(bank, `work/cur/log/archive/${tag(archDt)}-curated-no-close.md`, 'x\n');
  put(bank, `work/cur/log/${tag(oldDt)}-old-closed.md`, `---\nclosed: ${oldDt.toISOString()}\n---\nx\n`, 10 * 86400);
  put(bank, `work/aaa/log/${tag(openDt)}-other-proj.md`, 'x\n');
  g(bank, 'add', '-A');
  const before = g(bank, 'status', '--porcelain');
  const log0 = g(bank, 'log', '--oneline');
  const r = run(bank, repo, 'recent');
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^ {2}\d\d-\d\d \d\d:\d\d -> (\d\d-\d\d )?\d\d:\d\d closed {2}in-window$/m);
  assert.match(r.stdout, /^ {2}\d\d-\d\d \d\d:\d\d -> open \d+[mhd]\w* {2}newer-open$/m);
  assert.match(r.stdout, /^ {2}\d\d-\d\d \d\d:\d\d -> curated, no close time {2}curated-no-close$/m);
  assert.ok(r.stdout.indexOf('newer-open') < r.stdout.indexOf('in-window'));
  assert.doesNotMatch(r.stdout, /old-closed|\[uncurated\]/);
  assert.ok(r.stdout.indexOf('cur:') < r.stdout.indexOf('aaa:'));
  assert.equal(g(bank, 'status', '--porcelain'), before);
  assert.equal(g(bank, 'log', '--oneline'), log0);
  assert.equal(run(bank, repo, 'recent', '--days', '30').stdout.includes('old-closed'), true);
});

test('recent: per-project lines sorted by open time desc then name desc; no intent line', () => {
  const bank = mkbank(), repo = mkrepo('cur');
  const now = Date.now(), h1 = 3600 * 1000;
  const t1 = new Date(now - h1), t2 = new Date(now - 2 * h1);
  put(bank, `work/cur/log/${tag(t1)}-alpha.md`, 'Done:\n- x (backlog item-open)\n');
  put(bank, `work/cur/log/${tag(t1)}-bb-second.md`, 'x\n');
  put(bank, `work/cur/log/${tag(t2)}-beta.md`, 'x\n');
  put(bank, `work/zzz/log/${tag(t1)}-gamma.md`, 'x\n');
  const lines = run(bank, repo, 'recent', '--days', '30').stdout.split('\n').map(l => l.replace(/ open \d+[mhd]\w*/, ' open AGE'));
  const shown = lines.filter(l => /^ {2,}\S|^\S+:$/.test(l));
  const f1 = `${pad(t1.getMonth() + 1)}-${pad(t1.getDate())} ${pad(t1.getHours())}:${pad(t1.getMinutes())}`;
  const f2 = `${pad(t2.getMonth() + 1)}-${pad(t2.getDate())} ${pad(t2.getHours())}:${pad(t2.getMinutes())}`;
  assert.deepEqual(shown, [
    'cur:',
    `  ${f1} -> open AGE  bb-second`,
    `  ${f1} -> open AGE  alpha`,
    `  ${f2} -> open AGE  beta`,
    'zzz:',
    `  ${f1} -> open AGE  gamma`,
  ]);
  assert.doesNotMatch(lines.join('\n'), /intent:/);
});

test('recent: empty bank prints no sessions logged, exit 0', () => {
  const bank = mkbank(), repo = mkrepo('rec-empty');
  const r = run(bank, repo, 'recent');
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^no sessions logged$/m);
});

test('recent: --project lists only that project and combines with --days', () => {
  const bank = mkbank(), repo = mkrepo('cur');
  const now = Date.now(), d1 = 864e5;
  const recentDt = new Date(now - 0.5 * d1);
  const oldDt = new Date(now - 10 * d1);
  put(bank, `work/cur/log/${tag(recentDt)}-cur-recent.md`, 'x\n');
  put(bank, `work/other/log/${tag(recentDt)}-other-recent.md`, 'x\n');
  put(bank, `work/other/log/${tag(oldDt)}-other-old.md`, `---\nclosed: ${oldDt.toISOString()}\n---\nx\n`, 10 * 86400);

  const r1 = run(bank, repo, 'recent', '--project', 'other');
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /other:/);
  assert.match(r1.stdout, /other-recent/);
  assert.doesNotMatch(r1.stdout, /cur:|cur-recent|other-old/);

  const r2 = run(bank, repo, 'recent', '--project', 'other', '--days', '30');
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /other-recent/);
  assert.match(r2.stdout, /other-old/);
  assert.doesNotMatch(r2.stdout, /cur-recent/);

  const r3 = run(bank, repo, 'recent', '--days', '30', '--project', 'other');
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /other-old/);

  const missing = run(bank, repo, 'recent', '--project', 'ghost');
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr, "bank: recent: unknown project 'ghost'\n");
  assert.equal(missing.stdout, '');
});

test('recent: bad args and --file print usage, exit 2', () => {
  const bank = mkbank(), repo = mkrepo('rec-usage');
  const USAGE = 'usage: bank recent [--days N] [--project <name>]; run "bank recent --help"\n';
  for (const a of [['--days', '0'], ['--days', '-1'], ['--days', 'x'], ['--days', '1.5'], ['--days'], ['--project'], ['--project', '../bad'], ['--project', 'a', '--project', 'b'], ['--days', '2', '--days', '3'], ['--file', 'a.md'], ['--days', '2', '--file', 'a.md'], ['extra']]) {
    const r = run(bank, repo, 'recent', ...a);
    assert.equal(r.status, 2, a.join(' '));
    assert.equal(r.stderr, USAGE, a.join(' '));
    assert.equal(r.stdout, '', a.join(' '));
  }
});

test('recent: missing bank prints the missing-bank message, exit 2', () => {
  const repo = mkrepo('rec-nobank');
  const r = run(join(tmp(), 'absent'), repo, 'recent');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^bank: no bank at /);
  assert.match(r.stderr, /set MEMORY_BANK/);
  assert.equal(r.stdout, '');
});
