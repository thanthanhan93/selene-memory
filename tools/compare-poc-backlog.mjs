// Tool: compare new bank backlog list/show with the PoC on one shared temp bank. Run: node tools/compare-poc-backlog.mjs --poc <dir>. Used by: owner.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const NEW_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

/** @param {string[]} argv */
function parseArgs(argv) {
  let poc = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--poc') {
      if (!argv[i + 1]) {
        console.error('compare-poc-backlog: --poc needs a directory');
        process.exit(2);
      }
      poc = argv[++i];
    } else {
      console.error(`compare-poc-backlog: unknown arg: ${argv[i]}`);
      process.exit(2);
    }
  }
  if (!poc) {
    console.error('compare-poc-backlog: missing --poc <dir>');
    process.exit(2);
  }
  return { poc };
}

/** @param {string} cwd @param {...string} a */
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { cwd, encoding: 'utf8' });

function buildFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selene-compare-backlog-')));
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'shared-proj');
  const bin = join(base, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bank, { recursive: true });
  writeFileSync(join(bank, 'me.md'), '# How I work (me.md)\n');
  mkdirSync(repo, { recursive: true });
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'x\n');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-q', '-m', 'init');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'orca'), 0o755);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'gh'), 0o755);
  return { base, home, bank, repo, bin };
}

/** @param {string} root @param {string} bank @param {string} home @param {string} bin @param {string} cwd @param {string[]} args */
function runBank(root, bank, home, bin, cwd, args) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k === 'NODE_TEST_CONTEXT' || k === 'CLAUDECODE' || k === 'CLAUDE_CODE_SESSION_ID' || k.startsWith('OPENCODE') || k.startsWith('ANTIGRAVITY') || k === 'AGY') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_BANK = bank;
  env.PATH = `${bin}:${env.PATH || '/usr/bin:/bin'}`;
  const r = spawnSync(process.execPath, [join(root, 'bin', 'bank.mjs'), ...args], { cwd, env, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function main() {
  const { poc } = parseArgs(process.argv.slice(2));
  if (!existsSync(join(NEW_ROOT, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-backlog: new repo root lacks bin/bank.mjs: ${NEW_ROOT}`);
    return 2;
  }
  let pocRoot = '';
  try { pocRoot = realpathSync(poc); } catch { pocRoot = ''; }
  if (!pocRoot || !existsSync(join(pocRoot, 'bin', 'bank.mjs'))) {
    console.error(`compare-poc-backlog: PoC bank.mjs not found under ${poc}`);
    return 2;
  }
  if (pocRoot === NEW_ROOT) {
    console.error(`compare-poc-backlog: --poc resolves to the new repo root (${pocRoot}); pass an independent PoC checkout`);
    return 2;
  }
  const fx = buildFixture();
  try {
    const newAdd = runBank(NEW_ROOT, fx.bank, fx.home, fx.bin, fx.repo, ['backlog', 'add', 'Shared ticket', '--kind', 'feat', '--id', 'shared-ticket', '--intent', 'works both ways']);
    if (newAdd.status !== 0) {
      console.log(`FAIL new backlog add: exit ${newAdd.status}\n${newAdd.stderr}`);
      console.log('RESULT: FAIL (0/1)');
      return 1;
    }
    const checks = [
      { label: 'new->both backlog list', args: ['backlog', 'list'] },
      { label: 'new->both backlog show shared-ticket', args: ['backlog', 'show', 'shared-ticket'] },
    ];
    let passed = 0;
    for (const check of checks) {
      const newRun = runBank(NEW_ROOT, fx.bank, fx.home, fx.bin, fx.repo, check.args);
      const pocRun = runBank(pocRoot, fx.bank, fx.home, fx.bin, fx.repo, check.args);
      const same = newRun.status === pocRun.status && newRun.stdout === pocRun.stdout && newRun.stderr === pocRun.stderr;
      if (same) {
        passed++;
        console.log(`PASS ${check.label}`);
        continue;
      }
      console.log(`FAIL ${check.label}`);
      console.log(`exit: new=${newRun.status} poc=${pocRun.status}`);
      console.log(`--- new stdout ---\n${newRun.stdout}--- poc stdout ---\n${pocRun.stdout}`);
      console.log(`--- new stderr ---\n${newRun.stderr}--- poc stderr ---\n${pocRun.stderr}`);
      console.log(`RESULT: FAIL (${passed}/4)`);
      return 1;
    }
    const pocAdd = runBank(pocRoot, fx.bank, fx.home, fx.bin, fx.repo, ['backlog', 'add', 'Poc ticket', '--kind', 'chore', '--id', 'poc-ticket', '--intent', 'written by poc']);
    if (pocAdd.status !== 0) {
      console.log(`FAIL poc backlog add: exit ${pocAdd.status}\n${pocAdd.stderr}`);
      console.log(`RESULT: FAIL (${passed}/4)`);
      return 1;
    }
    checks.push(
      { label: 'poc->both backlog list', args: ['backlog', 'list'] },
      { label: 'poc->both backlog show poc-ticket', args: ['backlog', 'show', 'poc-ticket'] },
    );
    for (const check of checks.slice(2)) {
      const newRun = runBank(NEW_ROOT, fx.bank, fx.home, fx.bin, fx.repo, check.args);
      const pocRun = runBank(pocRoot, fx.bank, fx.home, fx.bin, fx.repo, check.args);
      const same = newRun.status === pocRun.status && newRun.stdout === pocRun.stdout && newRun.stderr === pocRun.stderr;
      if (same) {
        passed++;
        console.log(`PASS ${check.label}`);
        continue;
      }
      console.log(`FAIL ${check.label}`);
      console.log(`exit: new=${newRun.status} poc=${pocRun.status}`);
      console.log(`--- new stdout ---\n${newRun.stdout}--- poc stdout ---\n${pocRun.stdout}`);
      console.log(`--- new stderr ---\n${newRun.stderr}--- poc stderr ---\n${pocRun.stderr}`);
      console.log(`RESULT: FAIL (${passed}/4)`);
      return 1;
    }
    console.log(`RESULT: PASS (${passed}/4)`);
    return 0;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
