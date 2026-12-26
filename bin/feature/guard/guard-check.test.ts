import test from 'node:test';
import assert from 'node:assert/strict';
import { tmp, waitUntil } from '../../testkit.ts';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { decide, runFixtures, checkTimeoutMs } from './guard-check.ts';

const mk = (fm: Record<string, unknown>, check?: string, fixtures: Record<string, unknown> = {}, checkName = 'check.ts') => {
  const dir = join(tmp(), 'g dé');
  mkdirSync(dir, { recursive: true });
  if (typeof check === 'string') writeFileSync(join(dir, checkName), check);
  for (const [name, value] of Object.entries(fixtures)) {
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(join(dir, 'fixtures', name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  return { id: 'g', scope: 'global', dir, fm };
};
const BASH = (command: string) => ({ session_id: 's1', cwd: '/r', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const T = { timeoutMs: 20000 };
const SECRET = 'AKIA' + 'A'.repeat(16);

test('checkTimeoutMs: env override wins, default 2000', () => {
  const old = process.env.BANK_GUARD_CHECK_TIMEOUT_MS;
  try {
    delete process.env.BANK_GUARD_CHECK_TIMEOUT_MS;
    assert.equal(checkTimeoutMs(), 2000);
    process.env.BANK_GUARD_CHECK_TIMEOUT_MS = '250';
    assert.equal(checkTimeoutMs(), 250);
    process.env.BANK_GUARD_CHECK_TIMEOUT_MS = 'x';
    assert.equal(checkTimeoutMs(), 2000);
  } finally {
    if (old === undefined) delete process.env.BANK_GUARD_CHECK_TIMEOUT_MS; else process.env.BANK_GUARD_CHECK_TIMEOUT_MS = old;
  }
});

test('checkTimeoutMs: negative and fractional env fall back to 2000', () => {
  const old = process.env.BANK_GUARD_CHECK_TIMEOUT_MS;
  try {
    process.env.BANK_GUARD_CHECK_TIMEOUT_MS = '-5';
    assert.equal(checkTimeoutMs(), 2000);
    process.env.BANK_GUARD_CHECK_TIMEOUT_MS = '2.5';
    assert.equal(checkTimeoutMs(), 2000);
  } finally {
    if (old === undefined) delete process.env.BANK_GUARD_CHECK_TIMEOUT_MS; else process.env.BANK_GUARD_CHECK_TIMEOUT_MS = old;
  }
});

test('decide: match only, hit fires, miss does not, check.ts not run on a miss', async () => {
  const g = mk({ 'match-command': '^git push' });
  assert.deepEqual(await decide(g, BASH('git push origin'), T), { fire: true });
  const miss = await decide(g, BASH('ls'), T);
  assert.equal(miss.fire, false);
  assert.ok(!('error' in miss));
  const thrower = mk({ 'match-tool': 'Edit' }, 'export default () => { throw new Error("ran"); };');
  const r = await decide(thrower, BASH('ls'), T);
  assert.equal(r.fire, false);
  assert.ok(!('error' in r));
});

test('decide: no match key and no check.ts -> error no-fact-reading', async () => {
  assert.deepEqual(await decide(mk({}), BASH('ls'), T), { fire: false, error: 'no-fact-reading' });
});

test('decide: only check.mjs with a match key reports legacy-check and never runs it', async () => {
  const g = mk({ 'match-command': '^git push' }, "import { writeFileSync } from 'node:fs'; writeFileSync('ran.txt', 'x'); export default () => false;", {}, 'check.mjs');
  assert.deepEqual(await decide(g, BASH('git push origin'), T), { fire: false, error: 'legacy-check' });
  assert.equal(existsSync(join(g.dir, 'ran.txt')), false);
});

test('decide: only check.mjs with no match key reports legacy-check, not no-fact-reading', async () => {
  const g = mk({}, 'export default () => false;', {}, 'check.mjs');
  assert.deepEqual(await decide(g, BASH('ls'), T), { fire: false, error: 'legacy-check' });
});

test('decide: check.ts stays authoritative when check.mjs also exists', async () => {
  const g = mk({}, 'export default () => true;', {}, 'check.ts');
  writeFileSync(join(g.dir, 'check.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran.txt', 'x'); export default () => false;");
  assert.deepEqual(await decide(g, BASH('x'), T), { fire: true });
  assert.equal(existsSync(join(g.dir, 'ran.txt')), false);
});

test('decide: bad regex in match -> error bad-regex:match-command, fire false', async () => {
  assert.deepEqual(await decide(mk({ 'match-command': '(' }), BASH('ls'), T), { fire: false, error: 'bad-regex:match-command' });
});

test('decide: check.ts returning true, false, and {fire, detail}', async () => {
  const cases: Array<[string, { fire: boolean; detail?: string }]> = [
    ['true', { fire: true }],
    ['false', { fire: false }],
    ['({fire: true, detail: "3 turns"})', { fire: true, detail: '3 turns' }],
  ];
  const results = await Promise.all(cases.map(([body]) => decide(mk({}, `export default () => ${body};`), BASH('ls'), T)));
  cases.forEach(([body, want], i) => assert.deepEqual(results[i], want, body));
});

test('decide: check.ts module loads under type stripping, imports a sibling, and fires or passes', async () => {
  const g = mk({}, `import { limit } from './limit.ts';
interface Event { n: number }
const over = (event: Event): boolean => event.n > limit;
export default (event: Event) => ({ fire: over(event), detail: 'limit=' + limit });
`, {}, 'check.ts');
  writeFileSync(join(g.dir, 'limit.ts'), 'export const limit = 2;\n');
  assert.deepEqual(await decide(g, { n: 3 }, T), { fire: true, detail: 'limit=2' });
  assert.deepEqual(await decide(g, { n: 1 }, T), { fire: false, detail: 'limit=2' });
});

test('decide: effect and rewrite in a check result are dropped, not an error', async () => {
  const g = mk({}, 'export default () => ({ fire: true, detail: "d", effect: "inject", rewrite: { command: "ls" } });');
  const h = mk({}, 'export default () => ({ fire: true, effect: 123, rewrite: "x" });');
  const [rg, rh] = await Promise.all([decide(g, BASH('x'), T), decide(h, BASH('x'), T)]);
  assert.deepEqual(rg, { fire: true, detail: 'd' });
  assert.deepEqual(rh, { fire: true });
});

test('decide: async check and sync check behave the same', async () => {
  const a = mk({}, 'export default async e => e.n > 2;');
  const s = mk({}, 'export default e => e.n > 2;');
  const pairs = await Promise.all([1, 3].map(n => Promise.all([decide(a, { n }, T), decide(s, { n }, T)])));
  for (const [ra, rs] of pairs) assert.deepEqual(ra, rs);
});

test('decide: check.ts sees the event', async () => {
  const g = mk({}, 'export default e => e.n > 2;');
  const [r3, r1] = await Promise.all([decide(g, { n: 3 }, T), decide(g, { n: 1 }, T)]);
  assert.deepEqual(r3, { fire: true });
  assert.deepEqual(r1, { fire: false });
});

test('decide: match and check.ts both must pass', async () => {
  const g = mk({ 'match-command': '^git push' }, 'export default () => false;');
  assert.deepEqual(await decide(g, BASH('git push'), T), { fire: false });
});

test('decide: check.ts that throws -> fire false, error starts with "throw: "', async () => {
  const r = await decide(mk({}, "export default () => { throw new Error('boom é') }"), BASH('x'), T);
  assert.equal(r.fire, false);
  assert.equal(r.error, 'throw: boom é');
});

test('decide: check.ts that rejects -> error starts with "throw: "', async () => {
  const r = await decide(mk({}, "export default async () => { throw new Error('no') }"), BASH('x'), T);
  assert.equal(r.fire, false);
  assert.equal(r.error, 'throw: no');
});

test('decide: syntax error in check.ts -> error starts with "load: "', async () => {
  const r = await decide(mk({}, 'export default ((;'), BASH('x'), T);
  assert.equal(r.fire, false);
  assert.ok(r.error);
  assert.match(r.error, /^load: /);
});

test('decide: no default export -> error no-export', async () => {
  assert.deepEqual(await decide(mk({}, 'export const x = 1;'), BASH('x'), T), { fire: false, error: 'no-export' });
});

test('decide: bad return shapes -> error bad-return', async () => {
  const bodies = ['undefined', 'null', "'yes'", '1', '{}', "({fire: 'yes'})", '({fire: true, detail: 5})'];
  const results = await Promise.all(bodies.map(body => decide(mk({}, `export default () => ${body};`), BASH('x'), T)));
  bodies.forEach((body, i) => assert.deepEqual(results[i], { fire: false, error: 'bad-return' }, body));
});

test('decide: timeout -> fire false, error timeout, group killed', async () => {
  const g = mk({}, 'export default () => new Promise(() => setInterval(() => {}, 1000));');
  assert.deepEqual(await decide(g, BASH('x'), { timeoutMs: 300 }), { fire: false, error: 'timeout' });
});

test('decide: sync infinite loop -> timeout', async () => {
  const g = mk({}, 'export default () => { for (;;); };');
  assert.deepEqual(await decide(g, BASH('x'), { timeoutMs: 300 }), { fire: false, error: 'timeout' });
});

test('decide: process.exit(0) inside check -> error no-result; process.exit(3) -> exit:3', async () => {
  const [r0, r3] = await Promise.all([
    decide(mk({}, 'export default () => { process.exit(0); };'), BASH('x'), T),
    decide(mk({}, 'export default () => { process.exit(3); };'), BASH('x'), T),
  ]);
  assert.deepEqual(r0, { fire: false, error: 'no-result' });
  assert.deepEqual(r3, { fire: false, error: 'exit:3' });
});

test('decide: noise on stdout and stderr cannot change the result or leak', async () => {
  const g = mk({}, "export default () => { console.log('sk-TESTSECRET'); console.error('sk-TESTSECRET'); return true; };");
  const r = await decide(g, BASH('x'), T);
  assert.deepEqual(r, { fire: true });
  assert.ok(!JSON.stringify(r).includes('sk-TESTSECRET'));
});

test('decide: detail and error are redacted, one line and cut at 200 chars', async () => {
  const g = mk({}, `export default () => ({fire: true, detail: 'line1\\nline2 ${SECRET}'});`);
  const [r, long, err] = await Promise.all([
    decide(g, BASH('x'), T),
    decide(mk({}, "export default () => ({fire: true, detail: 'x'.repeat(500)});"), BASH('x'), T),
    decide(mk({}, `export default () => { throw new Error('a\\nb ${SECRET} ' + 'y'.repeat(500)); };`), BASH('x'), T),
  ]);
  assert.equal(r.fire, true);
  assert.ok(r.detail);
  assert.ok(!r.detail.includes(SECRET));
  assert.ok(!r.detail.includes('\n'));
  assert.ok(r.detail.startsWith('line1 line2'));
  assert.ok(long.detail);
  assert.equal(long.detail.length, 200);
  assert.ok(err.error);
  assert.ok(!err.error.includes(SECRET));
  assert.ok(!err.error.includes('\n'));
  assert.equal(err.error.length, 200);
});

test('decide: event with quotes, newlines and unicode round-trips', async () => {
  const cmd = "echo 'é' \"x\"\nnext";
  const g = mk({}, `export default e => e.tool_input.command === ${JSON.stringify(cmd)};`);
  assert.deepEqual(await decide(g, BASH(cmd), T), { fire: true });
});

test('decide: empty event {} and a check reading a missing field -> throw error, not a crash', async () => {
  const r = await decide(mk({}, 'export default e => e.tool_input.command.length > 0;'), {}, T);
  assert.equal(r.fire, false);
  assert.ok(r.error);
  assert.match(r.error, /^throw: /);
});

test('decide: unreadable check path (guard.dir does not exist) -> error', async () => {
  const g = mk({}, 'export default () => true;');
  g.dir = join(g.dir, 'missing');
  const r = await decide(g, BASH('x'), T);
  assert.equal(r.fire, false);
  assert.ok(r.error);
  assert.match(r.error, /^(spawn|load: )/);
});

test('decide: never rejects', async () => {
  const err: string[] = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r;
  try { await assert.doesNotReject(decide((null as any), {})); r = await decide((null as any), {}); } finally { console.error = le; }
  assert.equal(r.fire, false);
  assert.equal(typeof r.error, 'string');
  assert.equal(err.length, 2);
  for (const line of err) assert.match(line, /^bank guard: /);
});

test('decide: spawn error logs one stderr diagnostic line', async () => {
  const g = mk({}, 'export default () => true;');
  g.dir = join(g.dir, 'missing');
  const err: string[] = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r;
  try { r = await decide(g, BASH('x'), T); } finally { console.error = le; }
  assert.deepEqual(r, { fire: false, error: 'spawn' });
  assert.equal(err.length, 1);
  assert.match(err[0], /^bank guard: /);
});

test('decide: ctx.state.dir comes from BANK_GUARD_STATE_DIR env, empty without it', async () => {
  const bank = join(tmp(), 'bank');
  const expected = join(bank, '.cache', 'guard-state', 'global', 'g');
  mkdirSync(expected, { recursive: true });
  const g = mk({}, `import { existsSync } from 'node:fs';
export default (event, ctx) => ({ fire: !!ctx?.state?.dir && ctx.state.dir === ${JSON.stringify(expected)} && existsSync(ctx.state.dir) });`);
  const [withEnv, withoutEnv] = await Promise.all([
    decide(g, BASH('x'), { ...T, env: { BANK_GUARD_STATE_DIR: expected } }),
    decide(g, BASH('x'), T),
  ]);
  assert.deepEqual(withEnv, { fire: true });
  assert.deepEqual(withoutEnv, { fire: false });
});

const FIRE = { expect: 'fire', event: BASH('git push') };
const OK = { expect: 'pass', event: BASH('ls') };

test('runFixtures: passing guard', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, { 'fire.json': FIRE, 'ok.json': OK });
  assert.deepEqual(await runFixtures(g), { pass: true, failed: [] });
});

test('runFixtures: wrong outcome lists the fixture name', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, {
    'fire.json': { ...FIRE, expect: 'pass' },
    'ok.json': { ...OK, expect: 'fire' },
  });
  assert.deepEqual(await runFixtures(g), { pass: false, failed: ['fire', 'ok'] });
});

test('runFixtures: a check naming an effect does not fail the fixture, the effect is not read', async () => {
  const fixtures = { 'fire.json': FIRE, 'ok.json': OK };
  const g = mk({ effect: 'block' }, 'export default e => ({ fire: e.tool_input.command.startsWith("git push"), effect: "inject" });', fixtures);
  assert.deepEqual(await runFixtures(g), { pass: true, failed: [] });
});

test('runFixtures: zero fixtures -> no-fixtures; only fire -> missing-pass; only pass -> missing-fire', async () => {
  const fm = { 'match-command': '^git push' };
  assert.deepEqual(await runFixtures(mk(fm)), { pass: false, failed: ['no-fixtures'] });
  assert.deepEqual(await runFixtures(mk(fm, undefined, { 'fire.json': FIRE })), { pass: false, failed: ['missing-pass'] });
  assert.deepEqual(await runFixtures(mk(fm, undefined, { 'ok.json': OK })), { pass: false, failed: ['missing-fire'] });
});

test('runFixtures: unparsable json, bad expect, missing event are named', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, {
    'fire.json': FIRE, 'ok.json': OK,
    'bad.json': '{',
    'worse.json': { expect: 'maybe', event: {} },
    'noevent.json': { expect: 'fire' },
  });
  const r = await runFixtures(g);
  assert.equal(r.pass, false);
  assert.deepEqual(r.failed, ['bad', 'noevent', 'worse']);
});

test('runFixtures: a fixture file name outside [a-z][a-z0-9-]* is named as failed', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, { 'fire.json': FIRE, 'ok.json': OK, 'Bad_Name.json': FIRE, '1st.json': OK });
  assert.deepEqual((await runFixtures(g)).failed, ['1st', 'Bad_Name']);
});

test('runFixtures: an env that is not an object of strings fails the fixture', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, { 'fire.json': FIRE, 'ok.json': OK, 'num.json': { ...OK, env: { A: 1 } }, 'arr.json': { ...OK, env: ['A'] }, 'str.json': { ...OK, env: { A: '1' } } });
  assert.deepEqual((await runFixtures(g)).failed, ['arr', 'num']);
});

test('runFixtures: a check error fails the fixture', async () => {
  const g = mk({}, "export default () => { throw new Error('x'); };", { 'fire.json': FIRE, 'ok.json': OK });
  const r = await runFixtures(g);
  assert.equal(r.pass, false);
  assert.deepEqual(r.failed, ['fire', 'ok']);
});

test('runFixtures: non-json files are ignored', async () => {
  const g = mk({ 'match-command': '^git push' }, undefined, { 'fire.json': FIRE, 'ok.json': OK, 'notes.txt': 'hello' });
  assert.deepEqual(await runFixtures(g), { pass: true, failed: [] });
});

test('runFixtures: a check.ts guard with a count rule', async () => {
  const g = mk({}, 'export default e => e.n > 2;', {
    'fire.json': { expect: 'fire', event: { n: 3 } },
    'ok.json': { expect: 'pass', event: { n: 1 } },
  });
  assert.deepEqual(await runFixtures(g), { pass: true, failed: [] });
});

test('runFixtures: passes fixture env to child process', async () => {
  const check = 'export default () => ({ fire: process.env.TEST_FX_FIRE === "1" });';
  const g = mk({}, check, {
    'test-fire.json': { expect: 'fire', event: { tool_name: 'Bash' }, env: { TEST_FX_FIRE: '1' } },
    'test-pass.json': { expect: 'pass', event: { tool_name: 'Bash' }, env: { TEST_FX_FIRE: '0' } },
  });
  const res = await runFixtures(g);
  assert.equal(res.pass, true, res.failed?.join(', '));
});

test('runFixtures: stages an ephemeral state dir for the check and removes it after the run', async () => {
  const g = mk({}, `import { existsSync, writeFileSync } from 'node:fs';
export default (event, ctx) => { writeFileSync('stage.txt', ctx?.state?.dir ?? ''); return { fire: event.tool_input.command.startsWith('git push') && !!ctx?.state?.dir && existsSync(ctx.state.dir) }; };`, { 'fire.json': FIRE, 'ok.json': OK });
  assert.deepEqual(await runFixtures(g), { pass: true, failed: [] });
  const stage = readFileSync(join(g.dir, 'stage.txt'), 'utf8');
  assert.ok(stage.includes('bank-guard-fixture-'), stage);
  assert.ok(!existsSync(stage), stage);
});

const hangTimeoutMs = () => {
  const n = Number(process.env.BANK_GUARD_TEST_HANG_MS ?? '1500');
  return Number.isInteger(n) && n > 0 ? n : 1500;
};

const waitDead = (pid: number) => waitUntil(() => {
  try { process.kill(pid, 0); } catch (e) { const err = (e as NodeJS.ErrnoException); if (err.code === 'ESRCH') return true; throw e; }
  return false;
}, { pollMs: 5 });

test('invariant: check.ts runs in a separate killable process', async () => {
  const g = mk({}, `import { writeFileSync } from 'node:fs';
export default () => { writeFileSync('pid.txt', String(process.pid)); return new Promise(() => setInterval(() => {}, 1000)); };`);
  const r = await decide(g, BASH('x'), { timeoutMs: hangTimeoutMs() });
  assert.deepEqual(r, { fire: false, error: 'timeout' });
  const childPid = Number(readFileSync(join(g.dir, 'pid.txt'), 'utf8'));
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.notEqual(childPid, process.pid);
  await waitDead(childPid);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
});
