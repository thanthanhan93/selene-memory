// Tool: compare bank group learn report and file changes between this repo and the PoC on temp banks. Run: node tools/compare-poc-learn.mjs [--poc <dir>]. Used by: owner.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const DEFAULT_POC = '/Users/than.an/workspace/luna-bank-framework/.worktrees/lbf-363-group-memory-poc';
const NOW = '2026-12-23T20:00:00.000Z';
const SINCE = '2026-12-23T18:00:00.000Z';
const OWNER_MS = '2026-12-23T19:00:00.000Z';
const BEFORE_MS = '2026-12-23T18:59:00.000Z';
const GROUP = 'g';
const SCENARIOS = [
  { name: 'apply', runs: 3 },
  { name: 'propose', runs: 2 },
];

/**
 * @typedef {{ base: string, home: string, bank: string, repo: string, stubs: string }} Side
 * @typedef {{ code: number | null, out: string, err: string }} RunResult
 * @typedef {{ passed: number, total: number }} Tally
 */

/** @param {string[]} argv */
function parseArgs(argv) {
  let poc = DEFAULT_POC;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc' && argv[i + 1]) poc = argv[++i];
    else {
      console.error(`compare-poc-learn: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  return { poc };
}

/** @param {string} root @param {string} rel @param {string} s */
function put(root, rel, s) {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, s);
}

/** @param {string} work @param {string} label @returns {Side} */
function buildSide(work, label) {
  const base = join(work, label);
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const stubs = join(base, 'stubs');
  for (const d of [home, bank, repo, stubs]) mkdirSync(d, { recursive: true });
  put(bank, 'groups/g/group.json', JSON.stringify({ repos: [repo], bots: [] }) + '\n');
  put(bank, 'groups/g/guide.md', '# Group g guide\n\n- Run the smoke test before opening a PR.\n');
  put(bank, 'groups/g/howto/ops.md', '# Ops\n\n- Check the queue before a deploy.\n');
  put(bank, 'groups/g/cases.jsonl', JSON.stringify({
    at: '2026-12-20T00:00:00.000Z', text: 'Old words.', lesson: 'Old dropped lesson.', count: 1, status: 'dropped', droppedAt: '2026-12-20T00:00:00.000Z',
  }) + '\n');
  put(bank, 'groups/g/inbox.jsonl', [
    JSON.stringify({ at: '2026-12-23T19:05:00.000Z', text: 'Check the queue before a deploy.' }),
    JSON.stringify({ at: '2026-12-23T19:10:00.000Z', text: 'Keep replies short.' }),
  ].join('\n') + '\n');
  put(bank, 'me.md', '# How I work (me.md)\n\n- Keep replies short.\n');
  put(home, '.claude/projects/p/s.jsonl', [
    { type: 'assistant', timestamp: BEFORE_MS, cwd: repo, message: { content: 'assistant reply before the owner message' } },
    { type: 'user', timestamp: OWNER_MS, cwd: repo, promptSource: 'typed', turnOrigin: 'human', entrypoint: 'cli', message: { content: 'Always run the smoke test before opening a PR.' } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const claude = join(stubs, 'claude');
  writeFileSync(claude, [
    '#!/bin/sh',
    'cat >/dev/null',
    'case "$*" in',
    '  *"--model opus"*) printf \'%s\' \'{"result":"1 | ADD | guide | Run the smoke test first.\\ni1 | ADD | howto:ops.md | Do the smoke test before opening a PR.\\ni2 | ME | Keep replies short.","total_cost_usd":0.25}\' ;;',
    '  *) printf \'%s\' \'{"result":"1 | always run the smoke test | Run the smoke test first.","total_cost_usd":0.25}\' ;;',
    'esac',
  ].join('\n'));
  chmodSync(claude, 0o755);
  return { base, home, bank, repo, stubs };
}

/** @param {string} bank @param {number} runs */
function seedCursor(bank, runs) {
  put(bank, '.cache/group-learn/g.json', JSON.stringify({ lastRunAt: SINCE, cost: 0, runs, pending: [] }) + '\n');
}

/** @param {Side} side @returns {Record<string, string>} */
function makeEnv(side) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k === 'XDG_DATA_HOME' || k === 'NODE_TEST_CONTEXT') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = side.home;
  env.MEMORY_BANK = side.bank;
  env.PATH = `${side.stubs}:${env.PATH || ''}`;
  return env;
}

/** @param {string} root @param {Side} side @returns {RunResult} */
function runLearn(root, side) {
  const script = join(root, 'bin', 'bank.mjs');
  const r = spawnSync(process.execPath, [script, 'group', 'learn', '--group', GROUP, '--now', NOW, '--since', SINCE], {
    cwd: side.repo,
    env: makeEnv(side),
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr || r.error?.message || '' };
}

/** @param {Side} side @returns {string} */
function howtoSnapshot(side) {
  const dir = join(side.bank, 'groups', GROUP, 'howto');
  if (!existsSync(dir)) return '';
  return readdirSync(dir).filter(n => n.endsWith('.md')).sort().map(n => `--- ${n}\n${readFileSync(join(dir, n), 'utf8')}`).join('');
}

/** @param {Side} side @returns {Record<string, string>} */
function collectFiles(side) {
  const groupDir = join(side.bank, 'groups', GROUP);
  const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : '(missing)');
  return {
    'guide.md': read(join(groupDir, 'guide.md')),
    howto: howtoSnapshot(side),
    'cases.jsonl': read(join(groupDir, 'cases.jsonl')),
    'inbox.jsonl': read(join(groupDir, 'inbox.jsonl')),
    'me.md': read(join(side.bank, 'me.md')),
    'cursor': read(join(side.bank, '.cache', 'group-learn', `${GROUP}.json`)),
  };
}

/**
 * @param {string} pocRoot
 * @param {Side} newSide
 * @param {Side} pocSide
 * @param {string} scenario
 * @param {Tally} tally
 * @returns {boolean}
 */
function compareScenario(pocRoot, newSide, pocSide, scenario, tally) {
  const newRun = runLearn(NEW_ROOT, newSide);
  const pocRun = runLearn(pocRoot, pocSide);
  const fail = (/** @type {string} */ check, /** @type {string} */ detail) => {
    tally.total++;
    console.log(`FAIL ${scenario} ${check}`);
    console.log(detail);
    console.log(`RESULT: FAIL (${tally.passed}/${tally.total})`);
    return false;
  };
  if (newRun.code !== pocRun.code) {
    return fail('exit code', `new: ${newRun.code}\npoc: ${pocRun.code}\n--- new stderr ---\n${newRun.err}--- poc stderr ---\n${pocRun.err}`);
  }
  tally.total++; tally.passed++;
  if (newRun.out !== pocRun.out) {
    return fail('stdout', `--- new stdout ---\n${newRun.out}--- poc stdout ---\n${pocRun.out}--- new stderr ---\n${newRun.err}--- poc stderr ---\n${pocRun.err}`);
  }
  tally.total++; tally.passed++;
  const newFiles = collectFiles(newSide);
  const pocFiles = collectFiles(pocSide);
  for (const key of Object.keys(newFiles)) {
    if (newFiles[key] !== pocFiles[key]) {
      return fail(key, `--- new ${key} ---\n${newFiles[key]}\n--- poc ${key} ---\n${pocFiles[key]}`);
    }
    tally.total++; tally.passed++;
  }
  return true;
}

function main() {
  const { poc } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-learn: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-learn: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-learn: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-learn-')));
  const tally = { passed: 0, total: 0 };
  try {
    for (const s of SCENARIOS) {
      const newSide = buildSide(work, `${s.name}-new`);
      const pocSide = buildSide(work, `${s.name}-poc`);
      seedCursor(newSide.bank, s.runs);
      seedCursor(pocSide.bank, s.runs);
      if (!compareScenario(pocRoot, newSide, pocSide, s.name, tally)) return 1;
    }
    console.log(`PASS ${tally.passed}/${tally.total}`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
