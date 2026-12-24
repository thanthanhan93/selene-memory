import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkbank, tmp, putGuard, putSignals, run } from '../../testkit.mjs';
import { readGuards } from '../../entity/guard.mjs';
import { readSignals, signalDir } from '../../entity/guard-signal.mjs';
import { listLines, main, rowsOf } from './guard-list.mjs';
import { main as showMain } from './guard-show.mjs';

const NOW = new Date('2026-11-02T10:00:00Z');
const DAY = '2026-11-02';
/** @param {string} guard @param {string} kind @param {Record<string, unknown>} [extra] */
const sig = (guard, kind, extra = {}) => ({ guard, version: 'ffffffff', kind, ...extra });

/** @param {() => Promise<number>} fn */
async function capture(fn) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const log = console.log, error = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await fn();
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally { console.log = log; console.error = error; }
}
/** @param {string} line */
const cells = line => line.split(/ {2,}/);

test('list: one row per guard with counts, last fire date and behaviour', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha', { fm: { behaviour: 'alpha behaviour' } });
  putGuard(b, 'global', 'beta');
  await putSignals(b, 'global', [sig('alpha', 'run'), sig('alpha', 'run'), sig('alpha', 'fire'), sig('alpha', 'error'), sig('beta', 'run')], { now: NOW });
  const lines = listLines(readGuards(b), readSignals(b));
  assert.equal(lines.length, 3);
  assert.equal(lines[0], lines[0].replace(/ +$/, ''));
  assert.deepEqual(cells(lines[0]), ['id', 'scope', 'effect', 'runs', 'fires', 'errors', 'last', 'behaviour']);
  assert.deepEqual(cells(lines[1]), ['alpha', 'global', 'block', '2', '1', '1', DAY, 'alpha behaviour']);
  assert.deepEqual(cells(lines[2]), ['beta', 'global', 'block', '1', '0', '0', '-', 'b of beta']);
  assert.ok(!lines.join('\n').includes('coverage'));
  const at = lines[0].indexOf('behaviour');
  for (const l of lines.slice(1)) assert.ok(/^\S/.test(l.slice(at)) && /\s\s$/.test(l.slice(at - 2, at)), l);
});

test('list: empty signals gives zero counts and last dash', () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  const lines = listLines(readGuards(b), []);
  assert.deepEqual(cells(lines[1]).slice(3, 7), ['0', '0', '0', '-']);
});

test('list: no guards prints "no guards", exit 0', async () => {
  const b = mkbank();
  const r = await capture(() => main([], { bank: b, root: b }));
  assert.equal(r.code, 0);
  assert.equal(r.out, 'no guards');
});

test('list: id in two scopes prints two rows, one per scope', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'dup');
  putGuard(b, 'proj', 'dup');
  const r = await capture(() => main([], { bank: b, root: b }));
  assert.equal(r.code, 0);
  const rows = r.out.split('\n').slice(1);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(l => cells(l)[1]), ['global', 'proj']);
});

test('list: behaviour with quotes, a newline and unicode stays on one row, clipped', async () => {
  const b = mkbank();
  const beh = 'say "hi" next é 日本 '.repeat(8).trim();
  putGuard(b, 'global', 'quoted', { fm: { behaviour: beh } });
  putGuard(b, 'global', 'plain');
  const r = await capture(() => main([], { bank: b, root: b }));
  assert.equal(r.out.split('\n').length, 1 + 2);
  const row = r.out.split('\n').find(l => l.startsWith('quoted'));
  assert.ok(row);
  const text = row.slice(row.indexOf('say'));
  assert.ok(text.startsWith('say "hi" next é 日本'), text);
  assert.ok([...text].length <= 60 && text.endsWith('…'), text);
  const guards = readGuards(b);
  assert.ok(guards[1].fm);
  guards[1].fm.behaviour = 'line one\nline two\r\n"q" é';
  const lines = listLines(guards, []);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => !/[\r\n]/.test(l)));
  assert.ok(lines[2].endsWith('line one line two "q" é'), lines[2]);
});

test('list: --scope filters, --json prints one JSON line, unknown flag exits 2 with usage on stderr', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'g1');
  putGuard(b, 'proj', 'p1');
  await putSignals(b, 'global', [sig('g1', 'run'), sig('g1', 'fire')], { now: NOW });
  const scoped = await capture(() => main(['--scope', 'proj'], { bank: b, root: b }));
  assert.deepEqual(scoped.out.split('\n').map(l => cells(l)[0]), ['id', 'p1']);
  const json = await capture(() => main(['--json'], { bank: b, root: b }));
  assert.equal(json.out.split('\n').length, 1);
  /** @type {{ id: string, runs: number, last: string }[]} */
  const arr = JSON.parse(json.out);
  assert.deepEqual(arr.map(x => x.id), ['g1', 'p1']);
  assert.deepEqual(Object.keys(arr[0]), ['id', 'scope', 'effect', 'runs', 'fires', 'errors', 'last', 'behaviour']);
  assert.equal(arr[0].runs, 1);
  assert.equal(arr[0].last, DAY);
  const bad = await capture(() => main(['--nope'], { bank: b, root: b }));
  assert.equal(bad.code, 2);
  assert.equal(bad.out, '');
  assert.equal(bad.err, 'usage: bank guard list [--scope <scope>] [--json]; run "bank guard --help"');
  assert.equal((await capture(() => main(['stray'], { bank: b, root: b }))).code, 2);
});

test('list: bank folder missing -> NO_BANK message and exit 2', async () => {
  const r = await capture(() => main([], { bank: join(tmp(), 'gone') }));
  assert.equal(r.code, 2);
  assert.match(r.err, /^bank: no bank at /);
  assert.equal(r.out, '');
});

test('list: removed guards do not appear', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'live');
  const dir = join(b, 'guards', 'global', '.removed', 'old', 'abc12345');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'GUARD.md'), '---\nid: old\n---\nx\n');
  const r = await capture(() => main([], { bank: b, root: b }));
  assert.deepEqual(r.out.split('\n').map(l => cells(l)[0]), ['id', 'live']);
});

test('list via the CLI: bank guard list exits 0 and prints the repo guards', () => {
  const r = run(mkbank(), tmp(), 'guard', 'list');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^id +scope +effect +runs/);
  assert.ok(r.stdout.includes('tool-cap-block'));
});

test('list: a signal record of another version is still counted under the id', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  const [g] = readGuards(b);
  assert.notEqual(g.version, 'ffffffff');
  await putSignals(b, 'global', [sig('alpha', 'run'), { guard: 'alpha', version: g.version, kind: 'run' }, { guard: 'alpha', version: '', kind: 'run' }], { now: NOW });
  const lines = listLines([g], readSignals(b));
  assert.equal(cells(lines[1])[3], '3');
});

test('list and show: unreadable signal files are skipped without failing and valid counts remain', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  await putSignals(b, 'global', [sig('alpha', 'run'), sig('alpha', 'fire')], { now: NOW });
  mkdirSync(join(signalDir(b, 'global'), '2026-11-02-unreadable.jsonl'));
  const lr = await capture(() => main([], { bank: b, root: b }));
  assert.equal(lr.code, 0);
  assert.deepEqual(cells(lr.out.split('\n')[1]).slice(3, 6), ['1', '1', '0']);
  const sr = await capture(() => showMain(['alpha'], { bank: b, root: b }));
  assert.equal(sr.code, 0);
  assert.ok(sr.out.includes('counts (all versions): runs=1 fires=1 errors=0'));
});

test('list and show: malformed signal lines are skipped and valid counts remain', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  const dir = signalDir(b, 'global');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-11-02-badlines.jsonl'), [
    JSON.stringify({ ts: NOW.toISOString(), ...sig('alpha', 'run') }),
    '{not json',
    '[1, 2]',
    '"str"',
    JSON.stringify({ ts: NOW.toISOString(), ...sig('alpha', 'fire') }),
  ].join('\n') + '\n');
  const lr = await capture(() => main([], { bank: b, root: b }));
  assert.equal(lr.code, 0);
  assert.deepEqual(cells(lr.out.split('\n')[1]).slice(3, 6), ['1', '1', '0']);
  assert.match(lr.err, /malformed/);
  const sr = await capture(() => showMain(['alpha'], { bank: b, root: b }));
  assert.equal(sr.code, 0);
  assert.ok(sr.out.includes('counts (all versions): runs=1 fires=1 errors=0'));
  assert.match(sr.err, /malformed/);
});

test('list --json: a fire counts as a fire; no guard writer records a result, so rows carry no result counts', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'g1');
  await putSignals(b, 'global', [sig('g1', 'fire')], { now: NOW });
  const json = await capture(() => main(['--json'], { bank: b, root: b }));
  assert.equal(json.code, 0);
  const [row] = JSON.parse(json.out);
  assert.equal(row.fires, 1);
  assert.ok(!('changed' in row || 'unchanged' in row || 'failed' in row));
});

test('rowsOf: counts each guard from its own records, ignoring records without a guard name', () => {
  const guards = [
    { id: 'g-b', scope: 'global', fm: { effect: 'inject' }, body: '' },
    { id: 'g-a', scope: 'global', fm: { effect: 'block' }, body: '' },
    { id: 'g-idle', scope: 'proj', fm: {}, body: '' },
  ];
  const recs = [
    { ts: '2026-11-02T10:00:00Z', guard: 'g-a', version: '1', kind: 'run' },
    { ts: '2026-11-02T10:00:01Z', guard: 'g-a', version: '1', kind: 'fire' },
    { ts: '2026-11-02T10:00:02Z', guard: 'g-b', version: '1', kind: 'error' },
    { ts: '2026-11-02T10:00:03Z', guard: '-', version: '1', kind: 'latency' },
    { ts: '2026-11-02T10:00:04Z', version: '1', kind: 'run' },
  ];
  const rows = rowsOf(/** @type {any} */ (guards), /** @type {any} */ (recs));
  assert.deepEqual(rows.map(r => [r.id, r.runs, r.fires, r.errors, r.last]), [
    ['g-a', 1, 1, 0, '2026-11-02'],
    ['g-b', 0, 0, 1, '-'],
    ['g-idle', 0, 0, 0, '-'],
  ]);
});
