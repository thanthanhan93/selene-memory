import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmp, mkput, mkrepo } from '../testkit.mjs';

const MOD = new URL('./log-list.mjs', import.meta.url).href;
const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
/** @param {Date} dt */
const tag = dt => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}`;

/** @param {string} bank @param {string} repo @param {string} code */
function evalIn(bank, repo, code) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { recentData, recentLines } = await import(${JSON.stringify(MOD)}); ${code}`], { cwd: repo, env: { ...process.env, MEMORY_BANK: bank }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('recentData and recentLines: sorts projects (current first) and entries, formats open/closed/archived', () => {
  const bank = tmp(), repo = mkrepo('proj-me');
  const now = Date.now(), h1 = 3600 * 1000, d1 = 24 * h1;
  const openDt = new Date(now - 2 * h1), closedSame = new Date(now - h1);
  const prevDayOpen = new Date(now - 2 * d1), closedNext = new Date(now - d1);
  const put = mkput(0);

  put(bank, `work/proj-me/log/${tag(openDt)}-open-slug.md`, '---\nsession: s1\n---\nDone:\nx\n', 1800);
  put(bank, `work/proj-me/log/${tag(openDt)}-closed-same.md`, `---\nsession: s2\nclosed: ${closedSame.toISOString()}\n---\nDone:\n- did work\n`, 3600);
  put(bank, `work/proj-me/log/archive/${tag(prevDayOpen)}-arch-noclose.md`, '---\nsession: s3\n---\nDone:\nx\n', 7200);
  put(bank, `work/zeta/log/${tag(new Date(now - 30 * d1))}-too-old.md`, `---\nsession: s4\nclosed: ${new Date(now - 30 * d1).toISOString()}\n---\n`, 30 * d1 / 1000);
  put(bank, `work/alpha/log/${tag(prevDayOpen)}-cross-day.md`, `---\nsession: s5\nclosed: ${closedNext.toISOString()}\n---\n`, 3600);

  const { data, lines } = /** @type {{ data: Array<{ proj: string, entries: Array<{ f: string, run: string }> }>, lines: string[] }} */ (evalIn(bank, repo, `console.log(JSON.stringify({ data: recentData(7), lines: recentLines(7, ${now}).lines }));`));
  assert.deepEqual(data.map(d => d.proj), ['proj-me', 'alpha']);
  const meEntries = data[0].entries;
  assert.equal(meEntries.length, 3);
  assert.equal(meEntries[0].f.endsWith('-open-slug.md'), true);
  assert.equal(meEntries[1].f.endsWith('-closed-same.md'), true);
  assert.equal(meEntries[2].run, 'archived');

  const out = lines.join('\n');
  assert.equal(lines[0], 'proj-me:');
  assert.match(out, /open-slug/);
  assert.match(out, /open 30m/);
  assert.match(out, /closed\s+closed-same/);
  assert.match(out, /curated, no close time\s+arch-noclose/);
  assert.match(out, /alpha:/);
  assert.match(out, /\d{2}-\d{2} \d{2}:\d{2} closed\s+cross-day/);
  assert.equal(out.includes('too-old'), false);

  const long = /** @type {string[]} */ (evalIn(bank, repo, 'console.log(JSON.stringify(recentData(60).map(d => d.proj)));'));
  assert.deepEqual(long, ['proj-me', 'alpha', 'zeta']);
});

test('recentData: a log whose time equals the window start is included', () => {
  const bank = tmp(), repo = mkrepo('edge-proj');
  const now = Date.now(), d1 = 24 * 3600 * 1000;
  const exact = new Date(now - 7 * d1);
  const put = mkput(0);
  put(bank, `work/edge-proj/log/${tag(exact)}-exact-since.md`, `---\nsession: s\nclosed: ${exact.toISOString()}\n---\n`, 3600);
  const data = /** @type {Array<{ proj: string, entries: Array<{ f: string }> }>} */ (evalIn(bank, repo, `Date.now = () => ${now}; console.log(JSON.stringify(recentData(7)));`));
  const proj = data.find(d => d.proj === 'edge-proj');
  assert.ok(proj);
  assert.equal(proj.entries.some(e => e.f.endsWith('-exact-since.md')), true);
});
