// Tool: runs *.test.mjs and *.test.ts suites with isolated HOME and MEMORY_BANK. Run: npm test. Used by: CI, owner.
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TEST_ORCA_TIMEOUT_MS } from '../bin/testkit/env.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', '.cache', '.worktrees', '.git']);

export function buildTestEnv({ baseEnv = process.env, home, bank, cache }: { baseEnv?: NodeJS.ProcessEnv; home?: string; bank?: string; cache?: string } = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^(BANK_|ORCA_|XDG_|CLAUDE_CONFIG_DIR$|NODE_TEST_CONTEXT$)/.test(k)) continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_BANK = bank;
  env.BANK_ORCA_TIMEOUT_MS = TEST_ORCA_TIMEOUT_MS;
  if (cache) env.NODE_COMPILE_CACHE = cache;
  return env;
}

function collectTests(dir: string, rel: string, out: string[]): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) collectTests(join(dir, e.name), r, out);
    else if (e.name.endsWith('.test.mjs') || e.name.endsWith('.test.ts')) out.push(r);
  }
}

function main() {
  const tests: string[] = [];
  for (const top of ['bin', 'tools', 'guards', 'adapters', 'plugin']) collectTests(join(ROOT, top), top, tests);
  const home = mkdtempSync(join(tmpdir(), 'selene-test-home-'));
  const bank = mkdtempSync(join(tmpdir(), 'selene-test-bank-'));
  const cache = mkdtempSync(join(tmpdir(), 'selene-test-cache-'));
  const env = buildTestEnv({ baseEnv: process.env, home, bank, cache });
  try {
    if (process.argv.includes('--print-env')) {
      process.stdout.write(JSON.stringify(env) + '\n');
      return 0;
    }
    if (!tests.length) {
      console.error('test-run: no *.test.mjs or *.test.ts files under bin/, tools/, guards/, adapters/ or plugin/');
      return 1;
    }
    const r = spawnSync(process.execPath, ['--test', ...tests], { cwd: ROOT, env, stdio: 'inherit' });
    if (r.error) {
      console.error(`test-run: ${r.error.message}`);
      return 1;
    }
    return r.status ?? (r.signal ? 1 : 0);
  } finally {
    for (const d of [home, bank, cache]) {
      try { rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }
}

function isMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  process.exit(main());
}
