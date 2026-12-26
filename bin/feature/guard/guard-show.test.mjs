import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkbank, tmp, putGuard, putSignals, run } from '../../testkit.mjs';
import { readGuards } from '../../entity/guard.mjs';
import { readSignals } from '../../entity/guard-signal.mjs';
import { showLines, main } from './guard-show.mjs';

const NOW = new Date('2026-11-02T10:00:00Z');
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
/** @param {string} b @param {string} id @param {ReturnType<typeof readSignals>} [recs] */
const show = (b, id, recs = []) => {
  const g = readGuards(b).find(x => x.id === id);
  assert.ok(g);
  return showLines(g, recs);
};

test('show: prints the block in order: id, scope, behaviour, witness, event, fact, effect, created, version, tests, counts, message', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha', { fm: { fact: 'a fact', source: '[one, two]', event: '[before-tool, after-tool]', effect: 'inject' }, body: 'the message', fixtures: { a: {}, b: {} } });
  await putSignals(b, 'global', [sig('alpha', 'run'), sig('alpha', 'fire')], { now: NOW });
  const lines = await show(b, 'alpha', readSignals(b));
  const keys = ['id:', 'scope:', 'behaviour:', 'witness:', 'event:', 'fact:', 'effect:', 'created:', 'version:', 'tests:', 'counts (all versions):', 'counts v', 'message:'];
  const at = keys.map(k => lines.findIndex(l => l.startsWith(k)));
  assert.ok(at.every(i => i >= 0), JSON.stringify(keys.filter((_, i) => at[i] < 0)));
  assert.deepEqual([...at].sort((x, y) => x - y), at);
  assert.equal(lines[0], 'id: alpha');
  assert.ok(lines.includes('witness: one | two'));
  assert.ok(lines.includes('event: before-tool, after-tool'));
  assert.ok(lines.includes('tests: 2 fixture(s)'));
  assert.ok(lines.includes('counts (all versions): runs=1 fires=1 errors=0'));
  assert.deepEqual(lines.slice(lines.indexOf('message:')), ['message:', '  the message']);
  assert.ok(!lines.some(l => l.startsWith('snapshots:') || l.startsWith('check.mjs')));
});

test('show: counts are split by declaration version and the current one is marked', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  const [g] = readGuards(b);
  const recs = [
    { guard: 'alpha', version: 'aaaaaaaa', kind: 'run', ts: '2026-11-01T00:00:00.000Z' },
    { guard: 'alpha', version: 'aaaaaaaa', kind: 'fire', ts: '2026-11-01T00:00:01.000Z' },
    { guard: 'alpha', version: g.version, kind: 'run', ts: '2026-11-02T00:00:00.000Z' },
  ];
  const lines = await showLines(g, recs);
  assert.ok(lines.includes('counts (all versions): runs=2 fires=1 errors=0'));
  const v = lines.filter(l => l.startsWith('counts v'));
  assert.equal(v.length, 2);
  assert.ok(v[0].startsWith('counts vaaaaaaaa: runs=1 fires=1'), v[0]);
  assert.ok(v[1].startsWith(`counts v${g.version} (current): runs=1 fires=0`), v[1]);
});

test('show: no parent, false-positive, coverage or cli output', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha', { fm: { cli: '[claude]', parent: 'bug', 'false-positive': 'rare' } });
  const lines = await show(b, 'alpha');
  assert.ok(!lines.some(l => /^(parent|false-positive|coverage|parent coverage|cli)\b/.test(l)), lines.join('\n'));
});

test('show: a block guard has no snapshots line', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'blk');
  assert.ok(!(await show(b, 'blk')).some(l => l.startsWith('snapshots:')));
});

test('show: check.mjs source is printed after the message, labelled trusted', async () => {
  const b = mkbank();
  const src = 'const x = "q";\nconsole.log(`${x} é 日本`);\n// \'end\'\n';
  putGuard(b, 'global', 'chk', { check: src, body: 'm1\nm2' });
  const lines = await show(b, 'chk');
  const at = lines.indexOf('check.mjs (trusted code):');
  assert.ok(at > lines.indexOf('message:'));
  assert.deepEqual(lines.slice(at + 1), src.replace(/\n$/, '').split('\n').map(l => '  ' + l));
});

test('show: check.ts source is printed after the message, labelled check.ts', async () => {
  const b = mkbank();
  const src = 'export default (event: { n: number }): boolean => event.n > 2;\n';
  const dir = putGuard(b, 'global', 'chkts', { body: 'm' });
  writeFileSync(join(dir, 'check.ts'), src);
  const lines = await show(b, 'chkts');
  const at = lines.indexOf('check.ts (trusted code):');
  assert.ok(at > lines.indexOf('message:'));
  assert.deepEqual(lines.slice(at + 1), src.replace(/\n$/, '').split('\n').map(l => '  ' + l));
});

test('show: empty body prints (empty); CRLF body and a body with quotes and newlines print line by line', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'empty', { body: '' });
  putGuard(b, 'global', 'crlf', { body: 'one\r\ntwo' });
  putGuard(b, 'global', 'quotes', { body: 'say "hi"\n\n`x` \'y\' é' });
  /** @param {string} id */
  const tail = async id => { const l = await show(b, id); return l.slice(l.indexOf('message:')); };
  assert.deepEqual(await tail('empty'), ['message:', '  (empty)']);
  assert.deepEqual(await tail('crlf'), ['message:', '  one', '  two']);
  assert.deepEqual(await tail('quotes'), ['message:', '  say "hi"', '  ', '  `x` \'y\' é']);
});

test('show: empty signals prints all-zero counts and one version row absent', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'alpha');
  const lines = await show(b, 'alpha');
  assert.ok(lines.includes('counts (all versions): runs=0 fires=0 errors=0'));
  assert.ok(!lines.some(l => l.startsWith('counts v')));
});

test('show: unknown id -> exit 2 and message on stderr, stdout empty', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'real');
  mkdirSync(join(b, 'guards', 'global', '.removed', 'old', 'abc12345'), { recursive: true });
  for (const id of ['nope', '../x', '.removed']) {
    const r = await capture(() => main([id], { bank: b, root: b }));
    assert.equal(r.code, 2, id);
    assert.equal(r.out, '', id);
    assert.equal(r.err, `bank: guard show: unknown guard ${id}; run "bank guard --help"`);
  }
});

test('show: id in two scopes -> exit 2 naming both scopes; --scope picks one and exits 0', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'dup');
  putGuard(b, 'proj', 'dup');
  const amb = await capture(() => main(['dup'], { bank: b, root: b }));
  assert.equal(amb.code, 2);
  assert.equal(amb.err, 'bank: guard show: dup is declared in scopes global, proj; pass --scope <scope>; run "bank guard --help"');
  const ok = await capture(() => main(['dup', '--scope', 'proj'], { bank: b, root: b }));
  assert.equal(ok.code, 0);
  assert.ok(ok.out.split('\n').includes('scope: proj'));
});

test('show: no id -> usage, exit 2', async () => {
  const b = mkbank();
  const r = await capture(() => main([], { bank: b, root: b }));
  assert.equal(r.code, 2);
  assert.equal(r.err, 'usage: bank guard show <id> [--scope <scope>]; run "bank guard --help"');
  assert.equal((await capture(() => main(['--scope', 'x'], { bank: b, root: b }))).code, 2);
});

test('show: a removed id is unknown', async () => {
  const b = mkbank();
  const dir = join(b, 'guards', 'global', '.removed', 'old', 'abc12345');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'GUARD.md'), '---\nid: old\n---\nx\n');
  const r = await capture(() => main(['old'], { bank: b, root: b }));
  assert.equal(r.code, 2);
  assert.equal(r.err, 'bank: guard show: unknown guard old; run "bank guard --help"');
});

test('show via the CLI: bank guard show <id> exits 0, bank guard show nope exits 2', () => {
  const bank = mkbank();
  const ok = run(bank, tmp(), 'guard', 'show', 'tool-cap-block');
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.startsWith('id: tool-cap-block\n'), ok.stdout);
  const bad = run(bank, tmp(), 'guard', 'show', 'nope');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown guard nope/);
});

test('show: normal run prints declaration, message, fixture and signal counts, and check.mjs when present', async () => {
  const b = mkbank();
  putGuard(b, 'global', 'with-check', {
    fm: { fact: 'f', source: 'user order', event: 'before-tool', effect: 'block' },
    body: 'stop running that',
    check: 'export default () => true;\n',
    fixtures: { fire: { expect: 'fire', event: {} }, pass: { expect: 'pass', event: {} } },
  });
  putGuard(b, 'global', 'no-check', { body: 'match only msg' });
  await putSignals(b, 'global', [sig('with-check', 'run'), sig('with-check', 'fire')], { now: NOW });
  const withC = await capture(() => main(['with-check'], { bank: b, root: b }));
  assert.equal(withC.code, 0);
  for (const needle of [
    'id: with-check',
    'scope: global',
    'tests: 2 fixture(s)',
    'counts (all versions): runs=1 fires=1 errors=0',
    'message:\n  stop running that',
    'check.mjs (trusted code):\n  export default () => true;',
  ]) assert.ok(withC.out.includes(needle), needle);
  const noC = await capture(() => main(['no-check'], { bank: b, root: b }));
  assert.equal(noC.code, 0);
  assert.ok(noC.out.includes('message:\n  match only msg'));
  assert.ok(!noC.out.includes('check.mjs'));
});
