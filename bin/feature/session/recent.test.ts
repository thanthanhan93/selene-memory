import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, mkput, g, run, mkrepo, mkbank } from '../../testkit.ts';

const put = mkput(0);
const pad = (n: number) => String(n).padStart(2, '0');
const tag = (dt: Date) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}`;
const md = (ms: number) => { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dateIn = (ms: number, refMs: number) => new Date(refMs).getFullYear() === new Date(ms).getFullYear() ? md(ms) : `${new Date(ms).getFullYear()}-${md(ms)}`;
const hm = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const at = (now: number, daysAgo: number, h: number, m: number) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return d.getTime(); };
const putAt = (bank: string, rel: string, text: string, mtimeMs: number) => { put(bank, rel, text); utimesSync(join(bank, rel), mtimeMs / 1000, mtimeMs / 1000); };
const noStatusWords = (out: string) => {
  for (const line of out.split('\n').filter(l => l.startsWith('  '))) assert.equal(/\b(open|closed|curated)\b/.test(line), false, line);
};

test('recent: window on last change, closed: frontmatter, archived log, current project first, read-only', () => {
  const bank = mkbank(), repo = mkrepo('cur');
  const now = Date.now();
  const stampedOpen = at(now, 1, 9, 0), stampedChanged = at(now, 1, 12, 30), stamped = at(now, 1, 11, 15);
  const plainOpen = at(now, 1, 8, 30), plainChanged = at(now, 1, 13, 0);
  const archOpen = at(now, 2, 10, 0), archChanged = at(now, 1, 14, 0);
  const oldOpen = at(now, 10, 9, 0);
  const otherOpen = at(now, 1, 8, 0), otherChanged = at(now, 1, 15, 0);
  putAt(bank, `work/cur/log/${tag(new Date(stampedOpen))}-stamped-log.md`, `---\nclosed: ${new Date(stamped).toISOString()}\n---\nx\n`, stampedChanged);
  putAt(bank, `work/cur/log/${tag(new Date(plainOpen))}-plain-log.md`, 'x\n', plainChanged);
  putAt(bank, `work/cur/log/archive/${tag(new Date(archOpen))}-archived-log.md`, 'x\n', archChanged);
  putAt(bank, `work/cur/log/${tag(new Date(oldOpen))}-old-log.md`, `---\nclosed: ${new Date(oldOpen).toISOString()}\n---\nx\n`, oldOpen);
  putAt(bank, `work/aaa/log/${tag(new Date(otherOpen))}-other-log.md`, 'x\n', otherChanged);
  g(bank, 'add', '-A');
  const before = g(bank, 'status', '--porcelain');
  const log0 = g(bank, 'log', '--oneline');
  const r = run(bank, repo, 'recent');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^recent \(2d; newest open time first; local times\):$/m);
  assert.deepEqual(r.stdout.split('\n').filter(l => /^ {2,}\S|^\S+:$/.test(l)), [
    'cur:',
    `  ${md(stampedOpen)} ${hm(stampedOpen)} -> ${hm(stampedChanged)}  stamped-log`,
    `  ${md(plainOpen)} ${hm(plainOpen)} -> ${hm(plainChanged)}  plain-log`,
    `  ${dateIn(archOpen, archChanged)} ${hm(archOpen)} -> ${dateIn(archChanged, archOpen)} ${hm(archChanged)} archived  archived-log`,
    'aaa:',
    `  ${md(otherOpen)} ${hm(otherOpen)} -> ${hm(otherChanged)}  other-log`,
  ]);
  noStatusWords(r.stdout);
  assert.equal(r.stdout.includes(hm(stamped)), false, r.stdout);
  assert.doesNotMatch(r.stdout, /old-log/);
  assert.equal(g(bank, 'status', '--porcelain'), before);
  assert.equal(g(bank, 'log', '--oneline'), log0);
  assert.equal(run(bank, repo, 'recent', '--days', '30').stdout.includes('old-log'), true);
});

test('recent: per-project lines sorted by open time desc then name desc; no intent line', () => {
  const bank = mkbank(), repo = mkrepo('cur');
  const now = Date.now();
  const t1 = at(now, 1, 9, 0), t2 = at(now, 1, 8, 0);
  const changed1 = at(now, 1, 14, 0);
  putAt(bank, `work/cur/log/${tag(new Date(t1))}-alpha.md`, 'Done:\n- x (backlog item-open)\n', changed1);
  putAt(bank, `work/cur/log/${tag(new Date(t1))}-bb-second.md`, 'x\n', changed1);
  putAt(bank, `work/cur/log/${tag(new Date(t2))}-beta.md`, 'x\n', at(now, 1, 15, 30));
  putAt(bank, `work/zzz/log/${tag(new Date(t1))}-gamma.md`, 'x\n', at(now, 1, 16, 0));
  const r = run(bank, repo, 'recent', '--days', '30');
  assert.equal(r.status, 0, r.stderr);
  const shown = r.stdout.split('\n').filter(l => /^ {2,}\S|^\S+:$/.test(l));
  assert.deepEqual(shown, [
    'cur:',
    `  ${md(t1)} ${hm(t1)} -> ${hm(changed1)}  bb-second`,
    `  ${md(t1)} ${hm(t1)} -> ${hm(changed1)}  alpha`,
    `  ${md(t2)} ${hm(t2)} -> ${hm(at(now, 1, 15, 30))}  beta`,
    'zzz:',
    `  ${md(t1)} ${hm(t1)} -> ${hm(at(now, 1, 16, 0))}  gamma`,
  ]);
  noStatusWords(r.stdout);
  assert.doesNotMatch(r.stdout, /intent:/);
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
