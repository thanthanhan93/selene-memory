// Tool: check that the PoC bank search, check and sync still work on a temp bank after the new commands ran. Run: node tools/compare-poc-bank.mjs --poc <dir>. Used by: owner.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const QUERY = 'pool';
const EXPECTED_NOTE = 'knowledge/global/pool.md';
const NEW_RETRY_LINE = 'backoff grows with attempts';
const GIT_OPTS = ['-c', 'user.name=compare', '-c', 'user.email=compare@test', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

/**
 * @typedef {{ cmd: string, status: number | null, stdout: string, stderr: string }} CmdResult
 * @typedef {{ passed: number, total: number }} Tally
 */

/** @param {string[]} argv */
function parseArgs(argv) {
  let poc = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc') {
      if (!argv[i + 1]) {
        console.error('compare-poc-bank: --poc needs a directory');
        process.exit(2);
      }
      poc = argv[++i];
    } else {
      console.error(`compare-poc-bank: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (!poc) {
    console.error('compare-poc-bank: missing --poc <dir>');
    process.exit(2);
  }
  return { poc };
}

/** @param {string} root @param {string} rel @param {string} s */
function put(root, rel, s) {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, s);
}

/** @param {string} summary @param {string} source @param {string} body */
const note = (summary, source, body) => `---\nsource: ${source}\ncreated: 2026-01-01\nsummary: ${summary}\n---\n${body}\n`;

function buildFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-bank-')));
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const remote = join(base, 'remote.git');
  const cwd = join(base, 'cwd');
  for (const d of [home, bank, cwd]) mkdirSync(d, { recursive: true });
  put(home, '.gitconfig', '[user]\n\tname = compare\n\temail = compare@test\n');
  const evidence = join(base, 'evidence.md');
  put(base, 'evidence.md', '# Evidence\n\nSynthetic source file for the temp bank notes.\n');
  put(bank, '.gitignore', 'groups/g/inbox.jsonl\ngroups/g/cases.jsonl\n');
  put(bank, 'me.md', '# How I work (me.md)\n\n- Keep replies short.\n');
  put(bank, 'knowledge/global/pool.md', note('Database pool exhaustion', evidence, 'raise max connections for the pool'));
  put(bank, 'knowledge/p/retry.md', note('Retry with backoff', evidence, 'exponential backoff jitter'));
  put(bank, 'docs/guide.md', '# Bank guide\n\nRun bank search before guessing.\n');
  put(bank, 'groups/g/group.json', JSON.stringify({ repos: [], bots: [] }) + '\n');
  put(bank, 'groups/g/guide.md', '# Group g guide\n\n- When deploying, read `ops.md` first.\n');
  put(bank, 'groups/g/howto/ops.md', '# Ops\n\n- Check the queue before a deploy.\n');
  put(bank, 'groups/g/inbox.jsonl', JSON.stringify({ at: '2026-12-23T09:00:00.000Z', text: 'Owner wants short replies first.' }) + '\n');
  put(bank, 'groups/g/cases.jsonl', JSON.stringify({ at: '2026-12-23T09:00:00.000Z', text: 'Read the howto before a deploy.', lesson: 'Read ops.md before deploying.', count: 1, status: 'dropped', droppedAt: '2026-12-23T09:00:00.000Z' }) + '\n');
  return { base, home, bank, remote, cwd, evidence };
}

/** @param {string} home @param {string} bank @returns {Record<string, string>} */
function makeEnv(home, bank) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k === 'NODE_TEST_CONTEXT') continue;
    if (k === 'GIT_DIR' || k === 'GIT_WORK_TREE' || k === 'GIT_INDEX_FILE') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_BANK = bank;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/** @param {string} root @param {string[]} args @param {string} cwd @param {Record<string, string>} env @returns {CmdResult} */
function runBank(root, args, cwd, env) {
  const script = join(root, 'bin', 'bank.mjs');
  const cmd = `node ${script} ${args.join(' ')}`;
  const r = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });
  return { cmd, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr || r.error?.message || '' };
}

/** @param {string[]} args @param {string} cwd @param {Record<string, string>} env @returns {CmdResult} */
function gitRun(args, cwd, env) {
  const r = spawnSync('git', [...GIT_OPTS, ...args], { cwd, env, encoding: 'utf8' });
  return { cmd: `git ${args.join(' ')}`, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr || r.error?.message || '' };
}

/** @param {string[]} args @param {string} cwd @param {Record<string, string>} env @returns {string} */
function gitOut(args, cwd, env) {
  const r = gitRun(args, cwd, env);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim() || r.stdout.trim() || 'failed'}`);
  return r.stdout;
}

/** @param {CmdResult} r */
const show = r => `command: ${r.cmd}\nexit: ${r.status}\n--- stdout ---\n${r.stdout}--- stderr ---\n${r.stderr}`;

/** @param {CmdResult} r @returns {string} */
const expectOk = r => (r.status === 0 ? '' : show(r));

/** @param {CmdResult} r @param {string} needle @returns {string} */
function expectSearch(r, needle) {
  if (r.status !== 0) return show(r);
  if (!r.stdout.includes(needle)) return `stdout missing ${needle}\n${show(r)}`;
  return '';
}

/**
 * @param {Tally} tally
 * @param {string} name
 * @param {string} problem
 * @returns {boolean}
 */
function stepResult(tally, name, problem) {
  tally.total++;
  if (problem === '') {
    tally.passed++;
    return true;
  }
  console.log(`FAIL ${name}`);
  console.log(problem);
  console.log(`RESULT: FAIL (${tally.passed}/${tally.total})`);
  return false;
}

/** @param {{ base: string, remote: string }} fx @param {string[]} args @param {Record<string, string>} env @returns {CmdResult} */
const remoteGit = (fx, args, env) => gitRun(['--git-dir=' + fx.remote, ...args], fx.base, env);

/**
 * @param {{ base: string, remote: string }} fx
 * @param {number} before
 * @param {CmdResult} newSync
 * @param {Record<string, string>} env
 * @returns {{ after: number, problem: string }}
 */
function checkRemotePush(fx, before, newSync, env) {
  const countRun = remoteGit(fx, ['rev-list', '--count', 'main'], env);
  if (countRun.status !== 0) return { after: 0, problem: `${show(countRun)}\n--- new sync ---\n${show(newSync)}` };
  const after = Number(countRun.stdout.trim());
  const noteRun = remoteGit(fx, ['show', 'main:knowledge/p/retry.md'], env);
  let problem = '';
  if (after <= before) problem = `remote main commit count did not increase: ${before} -> ${after}`;
  else if (noteRun.status !== 0) problem = show(noteRun);
  else if (!noteRun.stdout.includes(NEW_RETRY_LINE)) problem = `remote note lacks the new line\n${show(noteRun)}`;
  return { after, problem: problem === '' ? '' : `${problem}\n--- new sync ---\n${show(newSync)}` };
}

/**
 * @param {{ base: string, remote: string, bank: string }} fx
 * @param {number} expectedCount
 * @param {Record<string, string>} env
 * @returns {string}
 */
function bankValidityProblem(fx, expectedCount, env) {
  const statusRun = gitRun(['status', '--porcelain'], fx.bank, env);
  if (statusRun.status !== 0) return show(statusRun);
  if (statusRun.stdout.trim() !== '') return `bank working tree not clean after sync\n${show(statusRun)}`;
  const countRun = remoteGit(fx, ['rev-list', '--count', 'main'], env);
  if (countRun.status !== 0) return show(countRun);
  if (Number(countRun.stdout.trim()) !== expectedCount) return `remote main count changed: ${expectedCount} -> ${countRun.stdout.trim()}`;
  const noteRun = remoteGit(fx, ['show', 'main:knowledge/p/retry.md'], env);
  if (noteRun.status !== 0) return show(noteRun);
  if (!noteRun.stdout.includes(NEW_RETRY_LINE)) return `remote note lost the new line\n${show(noteRun)}`;
  return '';
}

function main() {
  const { poc } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-bank: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-bank: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-bank: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const fx = buildFixture();
  const env = makeEnv(fx.home, fx.bank);
  const tally = { passed: 0, total: 0 };
  try {
    let remoteCountBefore = 0;
    try {
      gitOut(['init', '-q', '-b', 'main'], fx.bank, env);
      gitOut(['add', '-A'], fx.bank, env);
      gitOut(['commit', '-q', '-m', 'init'], fx.bank, env);
      gitOut(['init', '-q', '--bare', '-b', 'main', fx.remote], fx.base, env);
      gitOut(['remote', 'add', 'origin', fx.remote], fx.bank, env);
      gitOut(['push', '-q', '-u', 'origin', 'main'], fx.bank, env);
      remoteCountBefore = Number(gitOut(['--git-dir=' + fx.remote, 'rev-list', '--count', 'main'], fx.base, env).trim());
    } catch (e) {
      console.log(`FAIL setup: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }

    const newSearch = runBank(NEW_ROOT, ['search', '--fts-only', QUERY], fx.bank, env);
    if (!stepResult(tally, 'new search', expectSearch(newSearch, EXPECTED_NOTE))) return 1;
    const newCheck = runBank(NEW_ROOT, ['check'], fx.bank, env);
    if (!stepResult(tally, 'new check', expectOk(newCheck))) return 1;

    put(fx.bank, 'knowledge/p/retry.md', note('Retry with backoff', fx.evidence, `exponential backoff jitter\n- ${NEW_RETRY_LINE}`));
    const newSync = runBank(NEW_ROOT, ['sync'], fx.bank, env);
    if (!stepResult(tally, 'new sync', expectOk(newSync))) return 1;

    const pushed = checkRemotePush(fx, remoteCountBefore, newSync, env);
    if (!stepResult(tally, 'new sync pushed to remote', pushed.problem)) return 1;

    const pocSearch = runBank(pocRoot, ['search', '--fts-only', QUERY], fx.bank, env);
    if (!stepResult(tally, 'poc search', expectSearch(pocSearch, EXPECTED_NOTE))) return 1;
    const pocCheck = runBank(pocRoot, ['check'], fx.cwd, env);
    if (!stepResult(tally, 'poc check', expectOk(pocCheck))) return 1;
    const pocSync = runBank(pocRoot, ['sync'], fx.bank, env);
    if (!stepResult(tally, 'poc sync', expectOk(pocSync))) return 1;

    if (!stepResult(tally, 'bank valid after poc sync', bankValidityProblem(fx, pushed.after, env))) return 1;

    console.log(`PASS ${tally.passed}/${tally.total}`);
    return 0;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
