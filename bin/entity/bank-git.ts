// Bank git entity: owns bank-repo detection, the sync lock, stale index.lock clearing, path-scoped commits and history reads.
import { execFileSync } from 'node:child_process';
import { realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { cfg } from '../infra/config.ts';
import { gitLongMs, gitProcessIn } from '../infra/git.ts';
import { takeLock, lockToken, releaseLock } from '../infra/lock.ts';
import { cacheRoot } from './cache.ts';

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };

function runGitIn(bank: string, args: string[]) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: bank,
      env: GIT_ENV,
      encoding: 'utf8',
      timeout: gitLongMs(),
      maxBuffer: cfg('sync.git_max_buffer_bytes'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stdout?: string; stderr?: string; status?: number };
    return { status: typeof err.status === 'number' ? err.status : 1, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

const firstLine = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'failed';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const bankSyncLockDir = (bank: string): string => join(cacheRoot(bank), 'sync');

function syncLockWait(bank: string) {
  return {
    dir: bankSyncLockDir(bank),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('timeouts.lock_poll_ms'),
    until: Date.now() + cfg('timeouts.lock_wait_ms'),
  };
}

export async function acquireBankSyncLockAsync(bank: string): Promise<string | null> {
  const { dir, staleMs, pollMs, until } = syncLockWait(bank);
  for (;;) {
    if (takeLock(dir, Date.now(), process.pid, staleMs)) return lockToken(dir);
    if (Date.now() >= until) return null;
    await sleep(pollMs);
  }
}

export function acquireBankSyncLock(bank: string): string | null {
  const { dir, staleMs, pollMs, until } = syncLockWait(bank);
  for (;;) {
    if (takeLock(dir, Date.now(), process.pid, staleMs)) return lockToken(dir);
    if (Date.now() >= until) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
}

export function releaseBankSyncLock(bank: string, token: string | null): void {
  releaseLock(bankSyncLockDir(bank), token);
}

export function clearStaleIndexLock(bank: string): boolean {
  const lock = join(bank, '.git', 'index.lock');
  let age;
  try { age = Date.now() - statSync(lock).mtimeMs; } catch { return false; }
  if (age <= cfg('sync.index_lock_stale_ms') || gitProcessIn(bank) !== false) return false;
  try { rmSync(lock, { force: true }); return true; } catch { return false; }
}

function realPath(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

export function isBankGitRepo(bank: string): boolean {
  const res = runGitIn(bank, ['rev-parse', '--show-toplevel']);
  if (res.status !== 0) return false;
  const top = realPath(res.stdout.trim());
  const root = realPath(bank);
  return Boolean(top && root && top === root);
}

const literal = (p: string) => `:(literal)${p}`;

export function bankRelativePaths(bank: string, fullPaths: string[]): string[] {
  const root = realPath(bank) ?? bank;
  return fullPaths.map(p => relative(root, p).split(sep).join('/'));
}

export function uncommittedPaths(bank: string, relativePaths: string[]): string[] {
  const paths = [...new Set(relativePaths)].filter(Boolean);
  if (!paths.length || !isBankGitRepo(bank)) return [];
  const res = runGitIn(bank, ['status', '--porcelain', '--no-renames', '-uall', '-z', '--', ...paths.map(literal)]);
  if (res.status !== 0) throw new Error(`cannot read git status: ${firstLine(res)}`);
  const dirty = new Set<string>();
  for (const entry of res.stdout.split('\0').filter(Boolean)) dirty.add(entry.slice(3));
  return [...dirty];
}

function isStagedOnly(bank: string, rel: string): boolean {
  const cached = runGitIn(bank, ['diff', '--cached', '--quiet', 'HEAD', '--', literal(rel)]);
  if (cached.status === 0) return false;
  const work = runGitIn(bank, ['diff', '--quiet', 'HEAD', '--', literal(rel)]);
  return work.status === 0;
}

const indexContent = (bank: string, rel: string): string | null => {
  const res = runGitIn(bank, ['show', `:0:${rel}`]);
  return res.status === 0 ? res.stdout : null;
};

export function stagedOnlyContent(bank: string, relativePath: string): string | undefined {
  if (!isStagedOnly(bank, relativePath)) return undefined;
  return indexContent(bank, relativePath) ?? '';
}

function materializeStagedOnly(bank: string, paths: string[]): void {
  for (const rel of paths) {
    if (!isStagedOnly(bank, rel)) continue;
    const content = indexContent(bank, rel);
    const full = join(bank, rel);
    if (content === null) rmSync(full, { force: true });
    else writeFileSync(full, content);
  }
}

export function commitPaths(bank: string, relativePaths: string[], message: string): boolean {
  if (!isBankGitRepo(bank)) return false;
  const paths = [...new Set(relativePaths)].filter(Boolean);
  if (!paths.length) return false;
  materializeStagedOnly(bank, paths);
  const spec = paths.map(literal);
  const add = runGitIn(bank, ['add', '-A', '--', ...spec]);
  if (add.status !== 0) throw new Error(`git add failed: ${firstLine(add)}`);
  const commit = runGitIn(bank, ['commit', '-m', message, '--', ...spec]);
  if (commit.status !== 0) throw new Error(`git commit failed: ${firstLine(commit)}`);
  return true;
}

export function lastCommitChange(bank: string, relativePath: string, messageLine: string): { before: string; after: string } | null {
  if (!isBankGitRepo(bank)) return null;
  const log = runGitIn(bank, ['log', '-1', '--format=%H', `--grep=${messageLine}`, '--', literal(relativePath)]);
  const sha = log.stdout.trim();
  if (log.status !== 0 || !sha) return null;
  const after = runGitIn(bank, ['show', `${sha}:${relativePath}`]);
  if (after.status !== 0) return null;
  return { before: runGitIn(bank, ['show', `${sha}^:${relativePath}`]).stdout, after: after.stdout };
}

export function resetPathsToHead(bank: string, relativePaths: string[]): void {
  const paths = [...new Set(relativePaths)].filter(Boolean);
  if (!paths.length || !isBankGitRepo(bank)) return;
  runGitIn(bank, ['reset', '-q', 'HEAD', '--', ...paths.map(literal)]);
}
