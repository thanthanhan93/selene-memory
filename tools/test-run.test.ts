import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTestEnv } from './test-run.ts';
import { mkrepo, put, spawnBank, tmp } from '../bin/testkit.ts';
import { TEST_ORCA_TIMEOUT_MS } from '../bin/testkit/env.ts';
import { cfgDefault } from '../bin/infra/config.ts';
import { callerConfig, claudeEnv, run, seedPinnedPstack } from '../bin/feature/setup/setup-helpers.ts';

const RUNNER = fileURLToPath(new URL('./test-run.ts', import.meta.url));
const ENV_MODULE = fileURLToPath(new URL('../bin/testkit/env.ts', import.meta.url));

test('buildTestEnv sets temp HOME and MEMORY_BANK, sets the test orca timeout, and drops other inherited BANK_* and ORCA_* vars', () => {
  const home = join(tmpdir(), 'test-run-home-x');
  const bank = join(tmpdir(), 'test-run-bank-x');
  const cache = join(tmpdir(), 'test-run-cache-x');
  const env = buildTestEnv({
    baseEnv: { ...process.env, HOME: '/caller/home', MEMORY_BANK: '/caller/bank', BANK_ORCA_TIMEOUT_MS: '1', BANK_FOO: '1', BANK_ORCA_BOTS_DIR: '/x', ORCA_TERMINAL_HANDLE: 'term_x', ORCA_AGENT_LAUNCH: 'l1', KEEP_ME: 'yes' },
    home,
    bank,
    cache,
  });
  assert.equal(env.HOME, home);
  assert.equal(env.MEMORY_BANK, bank);
  assert.equal(env.NODE_COMPILE_CACHE, cache);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.BANK_ORCA_TIMEOUT_MS, TEST_ORCA_TIMEOUT_MS);
  assert.ok(Number(env.BANK_ORCA_TIMEOUT_MS) > cfgDefault('timeouts.orca_ms'));
  assert.deepEqual(Object.keys(env).filter(k => k.startsWith('BANK_') || k.startsWith('ORCA_')), ['BANK_ORCA_TIMEOUT_MS']);
});

test('--print-env prints a child env with a distinct temp HOME and MEMORY_BANK, the test orca timeout, and no other BANK_* or ORCA_* vars', () => {
  const callerHome = tmp('caller-home-');
  mkdirSync(join(callerHome, '.config/luna-bank/group-memory'), { recursive: true });
  writeFileSync(join(callerHome, '.config/luna-bank/group-memory/state.json'), JSON.stringify({ on: true }));
  const r = spawnSync(process.execPath, [RUNNER, '--print-env'], {
    env: { ...process.env, HOME: callerHome, MEMORY_BANK: '/old/bank', BANK_ORCA_TIMEOUT_MS: '1', BANK_FOO: 'x', ORCA_TERMINAL_HANDLE: 'term_x' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(r.stdout);
  assert.ok(env.HOME && env.HOME !== callerHome, `HOME ${env.HOME}`);
  assert.ok(env.MEMORY_BANK && env.MEMORY_BANK !== '/old/bank', `MEMORY_BANK ${env.MEMORY_BANK}`);
  assert.ok(env.NODE_COMPILE_CACHE && env.NODE_COMPILE_CACHE.includes('selene-test-cache-'), `NODE_COMPILE_CACHE ${env.NODE_COMPILE_CACHE}`);
  assert.equal(env.BANK_ORCA_TIMEOUT_MS, TEST_ORCA_TIMEOUT_MS);
  assert.ok(Number(env.BANK_ORCA_TIMEOUT_MS) > cfgDefault('timeouts.orca_ms'));
  assert.deepEqual(Object.keys(env).filter(k => k.startsWith('BANK_') || k.startsWith('ORCA_')), ['BANK_ORCA_TIMEOUT_MS']);
});

test('a caller HOME holding group-memory state.json on does not change context output', () => {
  const callerHome = tmp('caller-state-on-');
  const cleanHome = tmp('clean-home-');
  mkdirSync(join(callerHome, '.config/luna-bank/group-memory'), { recursive: true });
  writeFileSync(join(callerHome, '.config/luna-bank/group-memory/state.json'), JSON.stringify({ on: true }));
  const bank = tmp('ctx-bank-');
  const repo = mkrepo('proj');
  put(bank, 'me.md', '## Replies\n- ME_REPLY\n\n## Before acting\n- ME_WORK\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_LINE\n');
  const runWith = (caller: string) => {
    const home = tmp('run-home-');
    const env = buildTestEnv({ baseEnv: { ...process.env, HOME: caller, BANK_FOO: '1', ORCA_TERMINAL_HANDLE: 'term_x' }, home, bank });
    const r = spawnBank(['context', 'glossary'], { env, cwd: repo });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, home: env.HOME };
  };
  const dirty = runWith(callerHome);
  const clean = runWith(cleanHome);
  assert.equal(dirty.out, clean.out);
  assert.match(dirty.out, /ME_REPLY/);
  assert.notEqual(dirty.home, callerHome);
});

test('setup and uninstall under the test runner env write nothing to the caller CLAUDE_CONFIG_DIR or XDG folders', () => {
  const caller = callerConfig(), before = caller.snapshot(), home = tmp('runner-home-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const env = buildTestEnv({ baseEnv: { ...claudeEnv(home, { bank }), ...caller.vars }, home, bank });
  const setup = run(env, 'setup');
  assert.deepEqual(caller.snapshot(), before);
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  assert.ok(existsSync(join(home, '.claude/skills/handoff')));
  const uninstall = run(env, 'uninstall');
  assert.deepEqual(caller.snapshot(), before);
  assert.equal(uninstall.status, 0, uninstall.stdout + uninstall.stderr);
});

test('test runner passes tests, propagates failure exit code, and removes its temp HOME and MEMORY_BANK', () => {
  const repo = mkdtempSync(join(tmpdir(), 'run-repo-'));
  mkdirSync(join(repo, 'tools'), { recursive: true });
  mkdirSync(join(repo, 'bin/testkit'), { recursive: true });
  copyFileSync(RUNNER, join(repo, 'tools/test-run.ts'));
  copyFileSync(ENV_MODULE, join(repo, 'bin/testkit/env.ts'));
  const out = join(repo, 'child-env.json');
  writeFileSync(join(repo, 'bin/ok.test.mjs'), [
    "import { test } from 'node:test';",
    "import { writeFileSync } from 'node:fs';",
    "test('ok', () => { writeFileSync(process.env.OUT_FILE, JSON.stringify({ home: process.env.HOME, bank: process.env.MEMORY_BANK, cache: process.env.NODE_COMPILE_CACHE ?? null, foo: process.env.BANK_FOO ?? null, orca: process.env.ORCA_TERMINAL_HANDLE ?? null, orcaTimeout: process.env.BANK_ORCA_TIMEOUT_MS ?? null })); });",
  ].join('\n'));
  const callerHome = tmp('caller-run-home-');
  const env = { ...process.env, HOME: callerHome, MEMORY_BANK: '/old/bank', BANK_ORCA_TIMEOUT_MS: '1', BANK_FOO: 'x', ORCA_TERMINAL_HANDLE: 'term_x', OUT_FILE: out };
  const pass = spawnSync(process.execPath, [join(repo, 'tools/test-run.ts')], { env, encoding: 'utf8' });
  assert.equal(pass.status, 0, `${pass.stdout}${pass.stderr}`);
  const child = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(child.home && child.home !== callerHome);
  assert.ok(child.bank && child.bank !== '/old/bank');
  assert.ok(child.cache && child.cache.includes('selene-test-cache-'));
  assert.equal(child.foo, null);
  assert.equal(child.orca, null);
  assert.equal(child.orcaTimeout, TEST_ORCA_TIMEOUT_MS);
  assert.equal(existsSync(child.home), false, 'temp HOME removed');
  assert.equal(existsSync(child.bank), false, 'temp MEMORY_BANK removed');
  assert.equal(existsSync(child.cache), false, 'temp NODE_COMPILE_CACHE removed');

  writeFileSync(join(repo, 'bin/fail.test.mjs'), "import { test } from 'node:test';\ntest('fail', () => { throw new Error('boom'); });\n");
  const fail = spawnSync(process.execPath, [join(repo, 'tools/test-run.ts')], { env, encoding: 'utf8' });
  assert.notEqual(fail.status, 0);
  assert.match(`${fail.stdout}${fail.stderr}`, /boom/);
});

test('test runner discovers and runs *.test.ts files', () => {
  const repo = mkdtempSync(join(tmpdir(), 'run-ts-repo-'));
  mkdirSync(join(repo, 'tools'), { recursive: true });
  mkdirSync(join(repo, 'bin/testkit'), { recursive: true });
  copyFileSync(RUNNER, join(repo, 'tools/test-run.ts'));
  copyFileSync(ENV_MODULE, join(repo, 'bin/testkit/env.ts'));
  const out = join(repo, 'ts-ran.txt');
  writeFileSync(join(repo, 'bin/only.test.ts'), [
    "import { test } from 'node:test';",
    "import { writeFileSync } from 'node:fs';",
    "const marker: string = 'ts-ran';",
    "test('ts suite', () => { writeFileSync(process.env.TS_OUT_FILE, marker); });",
  ].join('\n'));
  const env = { ...process.env, HOME: tmp('caller-ts-home-'), MEMORY_BANK: '/old/bank', TS_OUT_FILE: out };
  const r = spawnSync(process.execPath, [join(repo, 'tools/test-run.ts')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(readFileSync(out, 'utf8'), 'ts-ran');
});
