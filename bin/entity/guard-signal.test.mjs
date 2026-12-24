import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { tmp } from '../testkit.mjs';
import { today } from '../infra/time.mjs';
import { cfgDefault } from '../infra/config.mjs';
import { appendSignal, readSignals, signalDir, sidSafe, signalStem, signalPlatform, SIGNAL_KINDS, SIGNAL_EFFECTS, DETAIL_MAX } from './guard-signal.mjs';

const NOW = new Date(2026, 10, 2, 10, 0, 0);
/** @param {string} file */
const lines = file => readFileSync(file, 'utf8').split('\n').filter(Boolean);
/** @param {string} bank @param {string | undefined} project @param {string} name @param {string} text */
const put = (bank, project, name, text) => { const d = signalDir(bank, project); mkdirSync(d, { recursive: true }); writeFileSync(join(d, name), text); };
const REC = { guard: 'g-one', version: '0a1b2c3d', kind: 'fire', effect: 'block' };

test('appendSignal: writes {ts, ...rec} to .cache/guards/<project>/<date>-<sid8>.jsonl and returns true', () => {
  const bank = tmp();
  assert.equal(appendSignal(REC, { bank, project: 'p', sid: 'sess1234-abcdef', now: NOW }), true);
  const file = join(bank, '.cache', 'guards', 'p', today(NOW) + '-sess1234.jsonl');
  const l = lines(file);
  assert.equal(l.length, 1);
  assert.deepEqual(JSON.parse(l[0]), { ts: NOW.toISOString(), guard: 'g-one', version: '0a1b2c3d', kind: 'fire', effect: 'block' });
});

test('appendSignal: two calls append in order and never rewrite', () => {
  const bank = tmp();
  const o = { bank, project: 'p', sid: 's1', now: NOW };
  appendSignal(REC, o);
  const file = join(signalDir(bank, 'p'), today(NOW) + '-s1.jsonl');
  const first = lines(file)[0];
  appendSignal({ guard: 'g-two', version: 'v', kind: 'run', result: 'changed' }, o);
  const l = lines(file);
  assert.equal(l.length, 2);
  assert.equal(l[0], first);
  assert.equal(JSON.parse(l[1]).guard, 'g-two');
});

test('appendSignal: no project or an invalid project writes under .cache/guards/global', () => {
  const bank = tmp();
  for (const project of [undefined, '', '../x', 'a/b', 'é']) assert.equal(appendSignal(REC, { bank, project, sid: 's', now: NOW }), true, String(project));
  assert.deepEqual(readdirSync(join(bank, '.cache', 'guards')), ['global']);
  assert.equal(lines(join(bank, '.cache', 'guards', 'global', today(NOW) + '-s.jsonl')).length, 5);
  assert.equal(existsSync(join(bank, '.cache', '.gitignore')), true);
});

test('appendSignal: sid is sanitised and cut to 8', () => {
  assert.equal(sidSafe('a-b c'), 'abc');
  for (const [sid, name] of [['../../etc/passwd', 'etcpassw'], ['é日本', 'nosid'], ['', 'nosid'], [undefined, 'nosid']]) {
    const bank = tmp();
    assert.equal(appendSignal(REC, { bank, project: 'p', sid, now: NOW }), true);
    assert.deepEqual(readdirSync(signalDir(bank, 'p')), [`${today(NOW)}-${name}.jsonl`], String(sid));
  }
});

test('appendSignal: creates missing .cache/guards/<project>, but not a missing bank', () => {
  const bank = tmp();
  assert.equal(existsSync(join(bank, '.cache')), false);
  assert.equal(appendSignal(REC, { bank, project: 'p', sid: 's', now: NOW }), true);
  assert.equal(existsSync(signalDir(bank, 'p')), true);
  const gone = join(tmp(), 'no-such-bank');
  assert.equal(appendSignal(REC, { bank: gone, project: 'p', sid: 's', now: NOW }), false);
  assert.equal(existsSync(gone), false);
});

test('appendSignal: copies only the record keys, so no fact value lands in the file', () => {
  const bank = tmp();
  appendSignal({ ...REC, value: 'sk-TESTSECRET', event: { tool: 'Bash' }, message: 'sk-TESTSECRET' }, { bank, project: 'p', sid: 's', now: NOW });
  const file = join(signalDir(bank, 'p'), today(NOW) + '-s.jsonl');
  assert.ok(!readFileSync(file, 'utf8').includes('sk-TESTSECRET'));
  const allowed = ['ts', 'guard', 'version', 'kind', 'effect', 'result', 'agent_id', 'detail'];
  for (const k of Object.keys(JSON.parse(lines(file)[0]))) assert.ok(allowed.includes(k), k);
});

test('appendSignal: detail is clipped to DETAIL_MAX and stays one line with quotes, newlines and U+2028', () => {
  const bank = tmp();
  const detail = 'a"b\nc d' + 'x'.repeat(300);
  appendSignal({ ...REC, detail }, { bank, project: 'p', sid: 's', now: NOW });
  const file = join(signalDir(bank, 'p'), today(NOW) + '-s.jsonl');
  const l = lines(file);
  assert.equal(l.length, 1);
  const got = JSON.parse(l[0]).detail;
  assert.equal(got.length, DETAIL_MAX);
  assert.ok(got.startsWith('a"b\nc d'));
});

test('appendSignal: clipping never leaves half a surrogate pair', () => {
  const bank = tmp();
  appendSignal({ ...REC, detail: 'x'.repeat(DETAIL_MAX - 1) + '😀' }, { bank, project: 'p', sid: 's', now: NOW });
  const got = JSON.parse(lines(join(signalDir(bank, 'p'), today(NOW) + '-s.jsonl'))[0]).detail;
  assert.doesNotMatch(got, /[\ud800-\udbff]$/);
});

test('appendSignal: unicode round-trips', () => {
  const bank = tmp();
  appendSignal({ ...REC, detail: '日本語 é ü' }, { bank, project: 'p', sid: 's', now: NOW });
  assert.equal(readSignals(bank)[0].detail, '日本語 é ü');
});

test('appendSignal: refuses an empty or invalid record and writes nothing', () => {
  const bank = tmp();
  for (const rec of [undefined, null, {}, { guard: '' }, { guard: 'g' }, { guard: 'g', kind: 'bogus' }, { guard: 'g', kind: 'pending' }, { guard: 'g', kind: 'delivered' }, { guard: 'g', kind: 'cap' }])
    assert.equal(appendSignal(rec, { bank, project: 'p', sid: 's', now: NOW }), false, JSON.stringify(rec));
  assert.equal(existsSync(join(bank, '.cache')), false);
});

test('appendSignal: accepts every SIGNAL_KINDS entry', () => {
  const bank = tmp();
  assert.deepEqual(SIGNAL_KINDS, ['run', 'fire', 'error', 'dispatcher', 'latency']);
  for (const kind of SIGNAL_KINDS) assert.equal(appendSignal({ guard: 'g', version: 'v', kind }, { bank, project: 'p', sid: 's', now: NOW }), true, kind);
  assert.deepEqual(readSignals(bank).map(r => r.kind), SIGNAL_KINDS);
});

test('appendSignal: never throws when the path is unusable', () => {
  const t = tmp();
  const file = join(t, 'a-file');
  writeFileSync(file, 'x');
  assert.equal(appendSignal(REC, { bank: file, project: 'p', sid: 's', now: NOW }), false);
  const bank = join(t, 'bank');
  mkdirSync(join(bank, '.cache', 'guards'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'guards', 'p'), 'x');
  assert.equal(appendSignal(REC, { bank, project: 'p', sid: 's', now: NOW }), false);
});

const CODE = `
const { appendSignal } = await import(process.env.GS_MOD);
const n = Number(process.env.GS_N);
for (let i = 0; i < n; i++) appendSignal({ guard: 'g', version: 'v', kind: 'run', detail: process.env.GS_TAG + ':' + i }, { bank: process.env.GS_BANK, project: 'p', sid: 'shared' });
`;

test('appendSignal: concurrent appends from separate processes lose and tear nothing', async () => {
  const bank = tmp();
  const mod = new URL('./guard-signal.mjs', import.meta.url).href;
  const N = 25, P = 8;
  await Promise.all(Array.from({ length: P }, (_, k) => new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', CODE], { env: { ...process.env, GS_MOD: mod, GS_BANK: bank, GS_TAG: `t${k}`, GS_N: String(N) } }, err => err ? reject(err) : resolve());
  })));
  const files = readdirSync(signalDir(bank, 'p'));
  assert.equal(files.length, 1);
  const l = lines(join(signalDir(bank, 'p'), files[0]));
  assert.equal(l.length, N * P);
  const got = new Set(l.map(x => JSON.parse(x).detail));
  const want = new Set(Array.from({ length: P }, (_, k) => Array.from({ length: N }, (_, i) => `t${k}:${i}`)).flat());
  assert.deepEqual(got, want);
});

test('readSignals: reads across projects, global and sessions in ts order', () => {
  const bank = tmp();
  /** @param {string} ts @param {string} guard */
  const r = (ts, guard) => JSON.stringify({ ts, guard, version: 'v', kind: 'run' }) + '\n';
  put(bank, 'p', '2026-11-02-aaaa.jsonl', r('2026-11-02T09:00:00.000Z', 'c'));
  put(bank, 'q', '2026-11-01-bbbb.jsonl', r('2026-11-01T09:00:00.000Z', 'a'));
  put(bank, undefined, '2026-11-02-cccc.jsonl', r('2026-11-02T01:00:00.000Z', 'b'));
  assert.deepEqual(readSignals(bank).map(x => x.guard), ['a', 'b', 'c']);
});

test('readSignals: still returns old pending, delivered and cap records', () => {
  const bank = tmp();
  /** @param {string} ts @param {string} kind */
  const r = (ts, kind) => JSON.stringify({ ts, guard: 'g', version: 'v', kind }) + '\n';
  put(bank, 'p', '2026-11-02-old.jsonl', r('2026-11-02T00:00:00.000Z', 'pending') + r('2026-11-02T00:00:01.000Z', 'delivered') + r('2026-11-02T00:00:02.000Z', 'cap'));
  assert.deepEqual(readSignals(bank).map(x => x.kind), ['pending', 'delivered', 'cap']);
});

test('readSignals: missing work, project without guards, empty file give []', () => {
  const bank = tmp();
  assert.deepEqual(readSignals(bank), []);
  mkdirSync(join(bank, 'work', 'p'), { recursive: true });
  assert.deepEqual(readSignals(bank), []);
  put(bank, 'q', '2026-11-02-x.jsonl', '');
  assert.deepEqual(readSignals(bank), []);
});

test('readSignals: skips blank, torn and non-object lines and keeps unicode', () => {
  const bank = tmp();
  const a = { ts: '2026-11-02T00:00:00.000Z', guard: 'g', version: 'v', kind: 'run', detail: '日本語' };
  const b = { ts: '2026-11-02T00:00:01.000Z', guard: 'h', version: 'v', kind: 'fire' };
  put(bank, 'p', '2026-11-02-s.jsonl', [JSON.stringify(a), '', '{"ts":"2026-11-02T00:00:00.000Z","guard":', '[1]', '"str"', 'null', JSON.stringify(b)].join('\n') + '\n');
  assert.deepEqual(readSignals(bank), [a, b]);
});

test('readSignals: ignores non-jsonl files and a directory named like a log', () => {
  const bank = tmp();
  const a = { ts: '2026-11-02T00:00:00.000Z', guard: 'g', version: 'v', kind: 'run' };
  put(bank, 'p', '2026-11-02-s.jsonl', JSON.stringify(a) + '\n');
  put(bank, 'p', 'notes.txt', JSON.stringify({ ...a, guard: 'no' }) + '\n');
  mkdirSync(join(signalDir(bank, 'p'), 'x.jsonl'));
  mkdirSync(join(bank, 'work', 'r'), { recursive: true });
  writeFileSync(join(bank, 'work', 'r', 'guards'), 'x');
  assert.deepEqual(readSignals(bank), [a]);
});

test('readSignals reads .cache/guards in ts order and ignores legacy work/<p>/guards', () => {
  const bank = tmp();
  /** @param {string} ts @param {string} guard */
  const r = (ts, guard) => JSON.stringify({ ts, guard, version: 'v', kind: 'run' }) + '\n';
  mkdirSync(join(bank, '.cache', 'guards', 'p'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'guards', 'p', '2026-11-02-a.jsonl'), r('2026-11-02T10:00:00.000Z', 'cache-p'));
  mkdirSync(join(bank, '.cache', 'guards', 'global'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'guards', 'global', '2026-11-02-b.jsonl'), r('2026-11-02T08:00:00.000Z', 'cache-global'));
  mkdirSync(join(bank, 'work', 'old', 'guards'), { recursive: true });
  writeFileSync(join(bank, 'work', 'old', 'guards', '2026-11-01-c.jsonl'), r('2026-11-01T07:00:00.000Z', 'legacy-old'));
  mkdirSync(join(bank, 'work', 'global', 'guards'), { recursive: true });
  writeFileSync(join(bank, 'work', 'global', 'guards', '2026-11-02-d.jsonl'), r('2026-11-02T09:00:00.000Z', 'legacy-global'));

  assert.deepEqual(readSignals(bank).map(x => x.guard), ['cache-global', 'cache-p']);
});

test('appendSignal: a new session file prunes signal files older than 30 days, keeps newer ones and other files', () => {
  const bank = tmp();
  /** @param {number} n */
  const day = n => today(new Date(NOW.getTime() - n * 864e5));
  put(bank, 'p', `${day(31)}-old00000.jsonl`, '{}\n');
  put(bank, 'global', `${day(45)}-old11111.jsonl`, '{}\n');
  put(bank, 'p', `${day(29)}-new00000.jsonl`, '{}\n');
  put(bank, 'p', 'notes.txt', 'x');
  assert.equal(appendSignal(REC, { bank, project: 'p', sid: 's', now: NOW }), true);
  assert.deepEqual(readdirSync(signalDir(bank, 'p')).sort(), [`${day(29)}-new00000.jsonl`, 'notes.txt', `${today(NOW)}-s.jsonl`].sort());
  assert.deepEqual(readdirSync(signalDir(bank, 'global')), []);
});

test('readSignals: a malformed line is skipped and reported once per file with its count', () => {
  const bank = tmp();
  put(bank, 'p', '2026-11-02-s1.jsonl', `${JSON.stringify(REC)}\n{not json\n[1,2]\n"str"\nbroken\n${JSON.stringify(REC)}\n`);
  const msgs = /** @type {string[]} */ ([]);
  const recs = readSignals(bank, { warn: m => msgs.push(m) });
  assert.equal(recs.length, 2);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /2026-11-02-s1\.jsonl/);
  assert.match(msgs[0], /4 malformed/);
});

test('readSignals: valid files report nothing', () => {
  const bank = tmp();
  put(bank, 'p', '2026-11-02-s1.jsonl', `${JSON.stringify(REC)}\n`);
  const msgs = /** @type {string[]} */ ([]);
  readSignals(bank, { warn: m => msgs.push(m) });
  assert.deepEqual(msgs, []);
});

test('appendSignal: appends local per-project per-session records and routes unresolved project to global', () => {
  const bank = tmp();
  const t1 = NOW, t2 = new Date(NOW.getTime() + 1000), t3 = new Date(NOW.getTime() + 2000), t4 = new Date(NOW.getTime() + 3000);
  assert.equal(appendSignal({ guard: 'g1', version: 'v1', kind: 'run' }, { bank, project: 'projA', sid: 'sessAAAA', now: t1 }), true);
  assert.equal(appendSignal({ guard: 'g1', version: 'v1', kind: 'fire', effect: 'block' }, { bank, project: 'projA', sid: 'sessAAAA', now: t2 }), true);
  assert.equal(appendSignal({ guard: 'g1', version: 'v1', kind: 'run' }, { bank, project: 'projA', sid: 'sessBBBB', now: t3 }), true);
  assert.equal(appendSignal({ guard: 'g2', version: 'v2', kind: 'run' }, { bank, project: '', sid: 'sessCCCC', now: t4 }), true);
  assert.deepEqual(readdirSync(signalDir(bank, 'projA')).sort(), [`${today(NOW)}-sessAAAA.jsonl`, `${today(NOW)}-sessBBBB.jsonl`]);
  assert.deepEqual(readdirSync(signalDir(bank, 'global')), [`${today(NOW)}-sessCCCC.jsonl`]);
  assert.equal(lines(join(signalDir(bank, 'projA'), `${today(NOW)}-sessAAAA.jsonl`)).length, 2);
  assert.equal(lines(join(signalDir(bank, 'global'), `${today(NOW)}-sessCCCC.jsonl`)).length, 1);
  assert.deepEqual(readSignals(bank, { withProject: true }).map(r => `${r.project}:${r.guard}:${r.kind}`), [
    'projA:g1:run', 'projA:g1:fire', 'projA:g1:run', 'global:g2:run',
  ]);
});

test('signalStem, signalPlatform, clip surrogate, shape, prune boundary, withFile, and sort ties', () => {
  assert.deepEqual(signalStem('2026-11-02-ses_123'), { date: '2026-11-02', sid: 'ses_123' });
  assert.deepEqual(['claude', 'opencode', 'agy', undefined, 'bogus'].map(cli => signalPlatform({ cli })), ['claude-code', 'opencode', 'agy', null, null]);

  const b = tmp();
  assert.equal(appendSignal(null, { bank: b }), false);
  assert.equal(appendSignal(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ ([])), { bank: b }), false);
  assert.equal(appendSignal({ guard: '', kind: 'run' }, { bank: b }), false);

  const surr = 'a'.repeat(DETAIL_MAX - 1) + '\uD83D\uDE00';
  assert.equal(appendSignal({ guard: 'g', kind: 'run', detail: surr }, { bank: b, sid: 's1', now: NOW }), true);
  let sigs = readSignals(b, { withFile: true });
  assert.equal(/** @type {string} */ (sigs[0].detail).length, DETAIL_MAX - 1);
  assert.equal(sigs[0].version, '');
  const firstSig = /** @type {{ file: string }} */ (/** @type {unknown} */ (sigs[0]));
  assert.equal(firstSig.file, `${today(NOW)}-s1`);

  const days = cfgDefault('windows.signal_days');
  const atCutoff = new Date(NOW.getTime() - days * 86400_000);
  const older = new Date(NOW.getTime() - (days + 1) * 86400_000);
  put(b, 'global', `${today(atCutoff)}-keep.jsonl`, JSON.stringify({ ts: atCutoff.toISOString(), guard: 'g', kind: 'run' }) + '\n');
  put(b, 'global', `${today(older)}-drop.jsonl`, JSON.stringify({ ts: older.toISOString(), guard: 'g', kind: 'run' }) + '\n');
  assert.equal(appendSignal({ guard: 'g', kind: 'run' }, { bank: b, sid: 's2', now: NOW }), true);
  const files = readdirSync(signalDir(b, 'global'));
  assert.ok(files.includes(`${today(atCutoff)}-keep.jsonl`));
  assert.ok(!files.includes(`${today(older)}-drop.jsonl`));

  put(b, 'global', `${today(NOW)}-tie-a.jsonl`, JSON.stringify({ ts: NOW.toISOString(), guard: 'g-tie-a', kind: 'run' }) + '\n');
  put(b, 'global', `${today(NOW)}-tie-b.jsonl`, JSON.stringify({ ts: NOW.toISOString(), guard: 'g-tie-b', kind: 'run' }) + '\n');
  sigs = readSignals(b);
  assert.deepEqual(sigs.map(s => s.guard), ['g', 'g', 'g', 'g-tie-a', 'g-tie-b']);
});

test('appendSignal: ignoreGitignoreError=true succeeds when .cache is 0o500 and .cache/guards/p already exists', () => {
  if (process.getuid && process.getuid() === 0) return;
  const b = tmp();
  mkdirSync(signalDir(b, 'p'), { recursive: true });
  chmodSync(join(b, '.cache'), 0o500);
  try {
    assert.equal(appendSignal({ guard: 'g', kind: 'run' }, { bank: b, project: 'p', sid: 's1', now: NOW }), true);
  } finally {
    chmodSync(join(b, '.cache'), 0o700);
    rmSync(b, { recursive: true });
  }
});

test('appendSignal ignores gitignore error when .cache is unwritable', () => {
  if (process.getuid && process.getuid() === 0) return;
  const b = tmp();
  mkdirSync(join(b, '.cache'));
  chmodSync(join(b, '.cache'), 0o500);
  try {
    assert.equal(appendSignal({ guard: 'g', kind: 'run' }, { bank: b, sid: 's1', now: NOW }), false);
  } finally {
    chmodSync(join(b, '.cache'), 0o700);
    rmSync(b, { recursive: true });
  }
});

test('signal tables: SIGNAL_EFFECTS pinned; shape keeps no result field', () => {
  const b = tmp();
  assert.deepEqual(SIGNAL_EFFECTS, ['block', 'inject']);
  assert.equal(appendSignal({ guard: 'g-one', version: 'v', kind: 'run', result: 'unchanged' }, { bank: b, sid: 's1', now: NOW }), true);
  const recs = readSignals(b);
  assert.equal(recs.length, 1);
  assert.ok(!('result' in recs[0]));
});

test('appendSignal: detail clips at exactly 200 bytes; an empty guard name is refused', () => {
  const bank = tmp();
  appendSignal({ ...REC, detail: 'y'.repeat(250) }, { bank, project: 'p', sid: 's', now: NOW });
  const got = JSON.parse(lines(join(signalDir(bank, 'p'), today(NOW) + '-s.jsonl'))[0]).detail;
  assert.equal(got.length, 200);
  assert.equal(appendSignal({ ...REC, guard: '', kind: 'run' }, { bank, project: 'p', sid: 's', now: NOW }), false);
});

test('appendSignal: accepts valid cli and string event, rejects invalid cli', () => {
  const bank = tmp();
  assert.equal(appendSignal({ ...REC, cli: 'claude', event: 'before-tool' }, { bank, project: 'p', sid: 's1', now: NOW }), true);
  assert.equal(appendSignal({ ...REC, cli: 'opencode', event: 'prompt-submit' }, { bank, project: 'p', sid: 's2', now: NOW }), true);
  assert.equal(appendSignal({ ...REC, cli: 'agy', event: 'after-tool' }, { bank, project: 'p', sid: 's3', now: NOW }), true);
  assert.equal(appendSignal({ ...REC, cli: 'bogus', event: 'before-tool' }, { bank, project: 'p', sid: 's4', now: NOW }), false);
  const recs = readSignals(bank);
  assert.equal(recs.length, 3);
  assert.deepEqual(recs.map(r => [r.cli, r.event]), [['claude', 'before-tool'], ['opencode', 'prompt-submit'], ['agy', 'after-tool']]);
});

test('readSignals: kinds pre-filters lines without counting skipped malformed lines and keeps exact kind matches', () => {
  const bank = tmp();
  const linesText = [
    JSON.stringify({ ts: '2026-11-02T00:00:00.000Z', guard: 'g1', version: '1', kind: 'run', detail: 'not an error' }),
    JSON.stringify({ ts: '2026-11-02T00:00:01.000Z', guard: 'g2', version: '1', kind: 'fire', effect: 'block' }),
    '{broken json without target token',
    JSON.stringify({ ts: '2026-11-02T00:00:02.000Z', guard: 'g3', version: '1', kind: 'error', detail: 'boom' }),
    JSON.stringify({ ts: '2026-11-02T00:00:03.000Z', guard: 'g4', version: '1', kind: 'latency', ms: 12 }),
  ].join('\n') + '\n';
  put(bank, 'p', '2026-11-02-s1.jsonl', linesText);

  const msgs = /** @type {string[]} */ ([]);
  const onlyErrors = readSignals(bank, { kinds: ['error'], warn: m => msgs.push(m) });
  assert.deepEqual(onlyErrors.map(r => [r.guard, r.kind]), [['g3', 'error']]);
  assert.equal(msgs.length, 0);

  const all = readSignals(bank, { warn: m => msgs.push(m) });
  assert.deepEqual(all.map(r => r.guard), ['g1', 'g2', 'g3', 'g4']);
  assert.equal(msgs.length, 1);
});

test('readSignals: sinceDate skips earlier dated files without reading them', () => {
  const bank = tmp();
  put(bank, 'p', '2026-10-01-old.jsonl', '{malformed old line\n' + JSON.stringify({ ts: '2026-10-01T00:00:00.000Z', guard: 'g-old', version: '1', kind: 'error' }) + '\n');
  put(bank, 'p', '2026-11-01-edge.jsonl', JSON.stringify({ ts: '2026-11-01T00:00:00.000Z', guard: 'g-edge', version: '1', kind: 'error' }) + '\n');
  put(bank, 'p', '2026-11-02-new.jsonl', JSON.stringify({ ts: '2026-11-02T00:00:00.000Z', guard: 'g-new', version: '1', kind: 'error' }) + '\n');

  const msgs = /** @type {string[]} */ ([]);
  const recent = readSignals(bank, { sinceDate: '2026-11-01', warn: m => msgs.push(m) });
  assert.deepEqual(recent.map(r => r.guard), ['g-edge', 'g-new']);
  assert.equal(msgs.length, 0);

  const all = readSignals(bank, { warn: m => msgs.push(m) });
  assert.deepEqual(all.map(r => r.guard), ['g-old', 'g-edge', 'g-new']);
  assert.equal(msgs.length, 1);
});

test('readSignals: memoizes closed signal files across reads, invalidates on change, and re-reads open files', () => {
  if (process.getuid && process.getuid() === 0) return;
  const bank = tmp();
  const closedDay = today(new Date(Date.now() - 864e5));
  const openDay = today();
  const closedName = `${closedDay}-closed01.jsonl`;
  const openName = `${openDay}-open0001.jsonl`;
  const closedLine1 = JSON.stringify({ ts: `${closedDay}T10:00:00.000Z`, guard: 'g-closed-1', version: '1', kind: 'error', detail: 'err1' }) + '\n';
  const closedRun = JSON.stringify({ ts: `${closedDay}T10:01:00.000Z`, guard: 'g-closed-run', version: '1', kind: 'run' }) + '\n';
  const openLine1 = JSON.stringify({ ts: `${openDay}T10:00:00.000Z`, guard: 'g-open-1', version: '1', kind: 'error', detail: 'open1' }) + '\n';
  put(bank, 'p', closedName, closedLine1 + closedRun);
  put(bank, 'p', openName, openLine1);
  const closedPath = join(signalDir(bank, 'p'), closedName);
  const openPath = join(signalDir(bank, 'p'), openName);

  try {
    const first = readSignals(bank, { withProject: true, withFile: true, kinds: ['error'] });
    assert.deepEqual(first.map(r => [r.guard, r.project, r.file]), [
      ['g-closed-1', 'p', `${closedDay}-closed01`],
      ['g-open-1', 'p', `${openDay}-open0001`],
    ]);

    chmodSync(closedPath, 0o000);
    chmodSync(openPath, 0o000);
    const warm = readSignals(bank, { withProject: true, withFile: true, kinds: ['error'] });
    assert.deepEqual(warm.map(r => [r.guard, r.project, r.file]), [
      ['g-closed-1', 'p', `${closedDay}-closed01`],
    ]);
    const warmPlain = readSignals(bank, { kinds: ['error'] });
    assert.equal('project' in warmPlain[0], false);
    assert.equal('file' in warmPlain[0], false);

    chmodSync(closedPath, 0o600);
    chmodSync(openPath, 0o600);
    const closedLine2 = JSON.stringify({ ts: `${closedDay}T10:02:00.000Z`, guard: 'g-closed-2', version: '1', kind: 'error', detail: 'err2' }) + '\n';
    writeFileSync(closedPath, closedLine1 + closedRun + closedLine2);
    const afterEdit = readSignals(bank, { withProject: true, withFile: true, kinds: ['error'] });
    assert.deepEqual(afterEdit.map(r => r.guard), ['g-closed-1', 'g-closed-2', 'g-open-1']);
  } finally {
    chmodSync(closedPath, 0o600);
    chmodSync(openPath, 0o600);
  }
});

test('readSignals: a today file untouched for the settle window is memoized and re-read once it grows', () => {
  if (process.getuid && process.getuid() === 0) return;
  const bank = tmp();
  const day = today();
  const name = `${day}-settled1.jsonl`;
  const line = (/** @type {string} */ guard) => JSON.stringify({ ts: `${day}T10:00:00.000Z`, guard, version: '1', kind: 'error' }) + '\n';
  put(bank, 'p', name, line('g-one'));
  const path = join(signalDir(bank, 'p'), name);
  const aged = new Date(Date.now() - 60_000);
  utimesSync(path, aged, aged);

  try {
    assert.deepEqual(readSignals(bank).map(r => r.guard), ['g-one']);
    chmodSync(path, 0o000);
    assert.deepEqual(readSignals(bank).map(r => r.guard), ['g-one'], 'unchanged file is served from the memo');
    chmodSync(path, 0o600);
    appendFileSync(path, line('g-two'));
    utimesSync(path, aged, aged);
    assert.deepEqual(readSignals(bank).map(r => r.guard), ['g-one', 'g-two']);
  } finally {
    chmodSync(path, 0o600);
  }
});

test('readSignals: repeated plain reads agree, return their own array, and see a new file', () => {
  const bank = tmp();
  const day = today(new Date(Date.now() - 864e5));
  const line = (/** @type {string} */ guard) => JSON.stringify({ ts: `${day}T10:00:00.000Z`, guard, version: '1', kind: 'run' }) + '\n';
  put(bank, 'p', `${day}-aaaa0001.jsonl`, line('g-a'));
  const first = readSignals(bank);
  const second = readSignals(bank);
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  second.pop();
  assert.equal(readSignals(bank).length, 1);
  put(bank, 'p', `${day}-bbbb0002.jsonl`, line('g-b'));
  assert.deepEqual(readSignals(bank).map(r => r.guard).sort(), ['g-a', 'g-b']);
});
