import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, mkput, mkrepo } from '../testkit.ts';

const MOD = new URL('./log-list.ts', import.meta.url).href;
const put = mkput(0);
const pad = (n: number) => String(n).padStart(2, '0');
const tag = (dt: Date) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}`;
const md = (ms: number) => { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ymd = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${md(ms)}`; };
const hm = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const at = (now: number, daysAgo: number, h: number, m: number) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return d.getTime(); };
const dateIn = (ms: number, refMs: number) => new Date(refMs).getFullYear() === new Date(ms).getFullYear() ? md(ms) : ymd(ms);
const putAt = (bank: string, rel: string, text: string, mtimeMs: number) => { put(bank, rel, text); utimesSync(join(bank, rel), mtimeMs / 1000, mtimeMs / 1000); };

function evalIn(bank: string, repo: string, code: string) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { recentData, recentLines } = await import(${JSON.stringify(MOD)}); ${code}`], { cwd: repo, env: { ...process.env, MEMORY_BANK: bank }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('recentData and recentLines: sorts projects (current first) and entries, shows open time then last change', () => {
  const bank = tmp(), repo = mkrepo('proj-me');
  const now = Date.now();
  const open1 = at(now, 1, 9, 20), changed1 = at(now, 1, 14, 45);
  const open2 = at(now, 1, 9, 15), changed2 = at(now, 1, 14, 40);
  const open3 = at(now, 2, 23, 0), changed3 = at(now, 1, 20, 5);
  const open4 = at(now, 30, 9, 0), changed4 = at(now, 30, 9, 0);
  const open5 = at(now, 3, 8, 30), changed5 = at(now, 1, 7, 20);
  const stamped = at(now, 1, 11, 0);

  putAt(bank, `work/proj-me/log/${tag(new Date(open2))}-alpha-log.md`, '---\nsession: s1\n---\nDone:\nx\n', changed2);
  putAt(bank, `work/proj-me/log/${tag(new Date(open1))}-bravo-fm.md`, `---\nsession: s2\nclosed: ${new Date(stamped).toISOString()}\n---\nDone:\n- did work\n`, changed1);
  putAt(bank, `work/proj-me/log/archive/${tag(new Date(open3))}-charlie-arch.md`, '---\nsession: s3\n---\nDone:\nx\n', changed3);
  putAt(bank, `work/zeta/log/${tag(new Date(open4))}-delta-old.md`, '---\nsession: s4\n---\n', changed4);
  putAt(bank, `work/alpha/log/${tag(new Date(open5))}-echo-cross.md`, '---\nsession: s5\n---\n', changed5);

  const { data, lines } = evalIn(bank, repo, `console.log(JSON.stringify({ data: recentData(7), lines: recentLines(7).lines }));`) as { data: Array<{ proj: string; entries: Array<{ f: string; archived: boolean }> }>; lines: string[] };
  assert.deepEqual(data.map(d => d.proj), ['proj-me', 'alpha']);
  const meEntries = data[0].entries;
  assert.equal(meEntries.length, 3);
  assert.equal(meEntries[0].f.endsWith('-bravo-fm.md'), true);
  assert.equal(meEntries[0].archived, false);
  assert.equal(meEntries[1].f.endsWith('-alpha-log.md'), true);
  assert.equal(meEntries[1].archived, false);
  assert.equal(meEntries[2].f.endsWith('-charlie-arch.md'), true);
  assert.equal(meEntries[2].archived, true);

  assert.deepEqual(lines, [
    'proj-me:',
    `  ${md(open1)} ${hm(open1)} -> ${hm(changed1)}  bravo-fm`,
    `  ${md(open2)} ${hm(open2)} -> ${hm(changed2)}  alpha-log`,
    `  ${dateIn(open3, changed3)} ${hm(open3)} -> ${dateIn(changed3, open3)} ${hm(changed3)} archived  charlie-arch`,
    'alpha:',
    `  ${dateIn(open5, changed5)} ${hm(open5)} -> ${dateIn(changed5, open5)} ${hm(changed5)}  echo-cross`,
  ]);

  const out = lines.join('\n');
  assert.equal(/\b(open|closed|curated)\b/.test(out), false, out);
  assert.equal(lines.some(l => l.includes('charlie-arch') && l.includes(' archived ')), true, out);
  assert.equal(lines.some(l => !l.includes('charlie-arch') && /\barchived\b/.test(l)), false, out);
  assert.equal(out.includes(hm(stamped)), false, out);
  assert.equal(out.includes('delta-old'), false, out);

  const long = evalIn(bank, repo, 'console.log(JSON.stringify(recentData(60).map(d => d.proj)));') as string[];
  assert.deepEqual(long, ['proj-me', 'alpha', 'zeta']);
});

test('recentLines: an open and a change on the same month-day in different years show the year on both dates', () => {
  const bank = tmp(), repo = mkrepo('proj-year');
  const now = Date.now();
  const changed = at(now, 1, 14, 45);
  const openDt = new Date(changed);
  openDt.setFullYear(openDt.getFullYear() - 1);
  const open = openDt.getTime();
  putAt(bank, `work/proj-year/log/${tag(openDt)}-year-span.md`, '---\nsession: sy\n---\n', changed);

  const lines = evalIn(bank, repo, 'console.log(JSON.stringify(recentLines(7).lines));') as string[];
  assert.deepEqual(lines, [
    'proj-year:',
    `  ${ymd(open)} ${hm(open)} -> ${ymd(changed)} ${hm(changed)}  year-span`,
  ]);
});

test('recentData: a log whose last change equals the window start is included', () => {
  const bank = tmp(), repo = mkrepo('edge-proj');
  const d1 = 24 * 3600 * 1000;
  const openDt = new Date(at(Date.now(), 7, 9, 0));
  const keep = `work/edge-proj/log/${tag(openDt)}-exact-since.md`;
  put(bank, keep, '---\nsession: s\n---\n');
  const exact = statSync(join(bank, keep)).mtimeMs;
  putAt(bank, `work/edge-proj/log/${tag(openDt)}-just-before.md`, '---\nsession: s2\n---\n', exact - 1000);

  const data = evalIn(bank, repo, `Date.now = () => ${exact + 7 * d1}; console.log(JSON.stringify(recentData(7)));`) as Array<{ proj: string; entries: Array<{ f: string }> }>;
  const proj = data.find(d => d.proj === 'edge-proj');
  assert.ok(proj);
  assert.equal(proj.entries.some(e => e.f.endsWith('-exact-since.md')), true);
  assert.equal(proj.entries.some(e => e.f.endsWith('-just-before.md')), false);
});
