// Tool: compare new bank search with the PoC on one temp bank. Run: node tools/compare-poc-search.mjs --poc <dir>. Used by: owner.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

/** @param {string[]} argv */
function parseArgs(argv) {
  let poc = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc') {
      if (!argv[i + 1]) {
        console.error('compare-poc-search: --poc needs a directory');
        process.exit(2);
      }
      poc = argv[++i];
    } else {
      console.error(`compare-poc-search: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (!poc) {
    console.error('compare-poc-search: missing --poc <dir>');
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-search-')));
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  mkdirSync(home, { recursive: true });
  mkdirSync(bank, { recursive: true });
  put(bank, 'knowledge/global/pool.md', note('Database pool exhaustion', 'src/pool.ts', 'raise max connections for the pool'));
  put(bank, 'knowledge/p/jet.md', note('Jet BigQuery export', 'jet-bq/export.py', 'tìm kiếm ngữ nghĩa với embeddings'));
  put(bank, 'knowledge/p/retry.md', note('Retry with backoff', 'src/retry.ts', 'exponential backoff jitter'));
  put(bank, 'knowledge/p/mixed.md', note('Kho tạm của Git', 'src/worktree.ts', 'kho tạm của Git worktree và cache'));
  put(bank, 'knowledge/p/dead.md', `---\nsource: src/dead.ts\ncreated: 2026-01-01\nsummary: Retired note\ninvalid_at: 2026-02-01\n---\nzephyr spectre note\n`);
  put(bank, 'docs/guide.md', '# Quokka manual\n\nquokka runbook reference\n');
  return { base, home, bank };
}

const QUERIES = [
  ['backoff'],
  ['pool', 'connections'],
  ['tìm kiếm'],
  ['tim kiem ngu nghia'],
  ['kho', 'tạm', 'của', 'Git'],
  ['zephyr'],
  ['quokka'],
  ['max', 'connections', 'pool'],
];
const JSON_QUERIES = [
  ['quokka'],
  ['backoff'],
];

/** @param {string} root @param {string} bank @param {string} home @param {string[]} args @returns {{ status: number | null, stdout: string, stderr: string }} */
function runSearch(root, bank, home, args) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k === 'NODE_TEST_CONTEXT') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_BANK = bank;
  const r = spawnSync(process.execPath, [join(root, 'bin', 'bank.mjs'), 'search', ...args], { cwd: bank, env, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function main() {
  const { poc } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-search: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-search: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-search: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const fx = buildFixture();
  try {
    const cmds = [
      ...QUERIES.map(q => ['--fts-only', ...q]),
      ...JSON_QUERIES.map(q => ['--json', '--fts-only', ...q]),
    ];
    let passed = 0;
    for (const args of cmds) {
      const newRun = runSearch(NEW_ROOT, fx.bank, fx.home, args);
      const pocRun = runSearch(pocRoot, fx.bank, fx.home, args);
      const same = newRun.status === pocRun.status && newRun.stdout === pocRun.stdout && newRun.stderr === pocRun.stderr;
      if (same) { passed++; continue; }
      console.log(`FAIL query: ${args.join(' ')}`);
      console.log(`exit: new=${newRun.status} poc=${pocRun.status}`);
      console.log(`--- new stdout ---\n${newRun.stdout}--- poc stdout ---\n${pocRun.stdout}`);
      console.log(`--- new stderr ---\n${newRun.stderr}--- poc stderr ---\n${pocRun.stderr}`);
      console.log(`RESULT: FAIL (${passed}/${cmds.length})`);
      return 1;
    }
    console.log(`PASS ${passed}/${cmds.length}`);
    return 0;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
