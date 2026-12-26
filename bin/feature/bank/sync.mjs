// Bank sync: commits and pushes bank changes with secret checks and a background mode.
import { readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { BANK } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { project, gitLongMs, gitProcessIn } from '../../infra/git.mjs';
import { takeLock, lockToken, releaseLock } from '../../infra/lock.mjs';
import { cacheRoot, initCacheDir } from '../../entity/cache.mjs';
import { spawnBankBg } from '../../infra/bg.mjs';
import { isDir } from '../../infra/fs.mjs';
import { secretHits } from '../../infra/secrets.mjs';
import { today } from '../../infra/time.mjs';
import { spawnDetached } from '../../infra/detach.mjs';
import { usageError } from '../../infra/help.mjs';

/** @param {string} text */
const secretIn = text => secretHits(text)[0]?.name;
/** @param {string} rel */
export const secretOf = rel => { try { return secretIn(readFileSync(join(BANK, rel), 'utf8')); } catch {} };
/** @param {{ stdout: string, stderr: string }} r */
const firstLine = r => (r.stderr || r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'failed';
/** @param {number} ms @returns {Promise<void>} */
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Removes `.git/index.lock` only when the git-process probe positively finds no git process working in the bank and the lock is older than `sync.index_lock_stale_ms`; a failed or timed-out probe keeps the lock.
 * @param {string} bank
 * @returns {boolean}
 */
function clearStaleIndexLock(bank) {
  const lock = join(bank, '.git', 'index.lock');
  let age;
  try { age = Date.now() - statSync(lock).mtimeMs; } catch { return false; }
  if (age <= cfg('sync.index_lock_stale_ms') || gitProcessIn(bank) !== false) return false;
  try { rmSync(lock, { force: true }); return true; } catch { return false; }
}

/** @param {string} bank @returns {string} */
const syncLockDir = bank => join(cacheRoot(bank), 'sync');

/** @param {string} dir @returns {Promise<string | null>} */
async function acquireSyncLock(dir) {
  const staleMs = cfg('timeouts.lock_stale_ms');
  const pollMs = cfg('timeouts.lock_poll_ms');
  const until = Date.now() + cfg('timeouts.lock_wait_ms');
  for (;;) {
    if (takeLock(dir, Date.now(), process.pid, staleMs)) return lockToken(dir);
    if (Date.now() >= until) return null;
    await sleep(pollMs);
  }
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
/**
 * @param {string[]} args
 * @param {number} [timeout]
 * @returns {Promise<{ status: number, stdout: string, stderr: string, error?: Error }>}
 */
const runGit = async (args, timeout = gitLongMs()) => {
  try {
    const { stdout, stderr } = await promisify(execFileCb)('git', args, { cwd: BANK, env: GIT_ENV, encoding: 'utf8', timeout, maxBuffer: cfg('sync.git_max_buffer_bytes') });
    return { status: 0, stdout, stderr };
  } catch (e) { const err = /** @type {NodeJS.ErrnoException & { stdout?: string, stderr?: string }} */ (e); return { status: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout || '', stderr: err.stderr || err.message }; }
};

/** @param {string} rel */
const stagedSecretOf = async rel => {
  const res = await runGit(['show', `:0:${rel}`]);
  if (res.status !== 0) throw new Error(`cannot read staged ${rel}: ${firstLine(res)}`);
  return secretIn(res.stdout);
};

/** @returns {Promise<{ path: string, staged: boolean }[]>} */
async function changedPaths() {
  const res = await runGit(['status', '--porcelain', '--no-renames', '-uall', '-z']);
  if (res.status !== 0) throw new Error(`cannot read git status: ${firstLine(res)}`);
  const entries = res.stdout.split('\0').filter(Boolean);
  /** @type {Map<string, boolean>} */
  const staged = new Map();
  for (const e of entries) staged.set(e.slice(3), staged.get(e.slice(3)) || (!/[ ?]/.test(e[0]) && e[0] !== 'D'));
  return [...staged].map(([path, isStaged]) => ({ path, staged: isStaged }));
}

const gitNetworkMs = () => cfg('timeouts.git_network_ms');
const NET_BUF_CAP = 1 << 20;
/**
 * One network git step with its own limit: execFile's timeout kills only the direct child, and a
 * hung git-remote-http can outlive it. Runs detached (own process group); on timeout SIGKILLs the group.
 * @param {string[]} args
 * @param {string} step
 * @returns {Promise<{ status: number, stdout: string, stderr: string, timedOut: boolean, error?: Error }>}
 */
const runGitNet = (args, step) => new Promise(resolve => {
  const limit = gitNetworkMs();
  const child = spawnDetached('git', args, { cwd: BANK, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', timedOut = false, settled = false;
  child.stdout?.on('data', d => { if (out.length < NET_BUF_CAP) out += d; });
  child.stderr?.on('data', d => { if (err.length < NET_BUF_CAP) err += d; });
  /** @param {number} status @param {string} stderr */
  const done = (status, stderr) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status, stdout: out, stderr, timedOut }); } };
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-/** @type {number} */ (child.pid), 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }, limit);
  child.on('close', code => done(typeof code === 'number' ? code : 1, timedOut ? `${step} timed out after ${Math.round(limit / 1000)}s (BANK_GIT_NETWORK_TIMEOUT_MS)${err ? `: ${err.split(/\r?\n/)[0]}` : ''}` : err));
  child.on('error', e => done(1, timedOut ? err : e.message));
});

export async function snapshotBank(msgFile = '') {
  /** @type {Array<{ level: 'error' | 'warn', text: string }>} */
  const messages = [];
  if (!existsSync(BANK) || !isDir(BANK)) {
    messages.push({ level: 'error', text: 'bank sync: not a git repository' });
    return { code: 1, stop: true, committed: false, held: [], messages };
  }
  if (msgFile) {
    try { readFileSync(msgFile); } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      messages.push({ level: 'error', text: usageError('sync', `bank sync: cannot read --msg file: ${err.code || err.message}`) });
      return { code: 1, stop: true, committed: false, held: [], messages };
    }
  }
  const isRepo = await runGit(['rev-parse', '--is-inside-work-tree']);
  if (isRepo.status !== 0 || isRepo.stdout.trim() !== 'true') {
    messages.push({ level: 'error', text: 'bank sync: not a git repository' });
    return { code: 1, stop: true, committed: false, held: [], messages };
  }

  const branchRes = await runGit(['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = branchRes.stdout.trim();
  if (branchRes.status !== 0 || !branch) {
    messages.push({ level: 'error', text: 'bank sync: detached HEAD' });
    return { code: 1, stop: true, committed: false, held: [], messages };
  }

  if (clearStaleIndexLock(BANK)) messages.push({ level: 'warn', text: 'bank sync: removed stale .git/index.lock' });

  {
    const unmerged = (await runGit(['diff', '--name-only', '--diff-filter=U'])).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (unmerged.length) {
      messages.push({ level: 'error', text: `bank sync: unresolved conflict in ${unmerged.join(', ')}, skipped (resolve by hand)` });
      return { code: 0, stop: true, committed: false, held: [], messages };
    }
    if ((await runGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).status === 0) {
      messages.push({ level: 'error', text: 'bank sync: merge in progress, skipped (finish or abort it)' });
      return { code: 0, stop: true, committed: false, held: [], messages };
    }
  }

  const held = [], keepLocal = [], unstage = [], scanMessages = [];
  try {
    for (const { path, staged } of await changedPaths()) {
      const localName = secretOf(path);
      const stagedName = staged ? await stagedSecretOf(path) : undefined;
      const name = localName ?? stagedName;
      if (!name) continue;
      scanMessages.push({ level: 'warn', text: `bank sync: held back ${path} (possible secret ${name})` });
      held.push(path);
      if (localName) keepLocal.push(path);
      if (localName && stagedName) unstage.push(path);
    }
  } catch (e) {
    const err = /** @type {Error} */ (e);
    messages.push({ level: 'error', text: `bank sync: ${firstLine({ stdout: '', stderr: err.message || '' })}` });
    return { code: 1, stop: true, committed: false, held: [], messages };
  }
  messages.push(...scanMessages);
  let snap = unstage.length ? await runGit(['reset', '-q', '--', ...unstage.map(f => `:(literal)${f}`)]) : { status: 0, stdout: '', stderr: '' };
  if (snap.status === 0) snap = await runGit(['add', '-A', '--', '.', ...keepLocal.map(f => `:(exclude,literal)${f}`)]);
  let committed = false;
  if (snap.status === 0 && (await runGit(['diff', '--cached', '--quiet'])).status !== 0) {
    const day = today();
    snap = await runGit(['commit', '-q', ...(msgFile ? ['-F', msgFile] : ['-m', `bank: ${project() || 'snapshot'} ${day}`])]);
    if (snap.status === 0) committed = true;
  }
  if (snap.status !== 0) {
    messages.push({ level: 'error', text: `bank sync: commit failed: ${firstLine(snap)}` });
    return { code: 0, stop: true, committed: false, held, messages };
  }
  return { code: 0, stop: false, committed, held, messages };
}

/** @param {string} msgFile @returns {Promise<{ code: number, unpushed: string }>} */
async function runSyncSteps(msgFile) {
  const snapRes = await snapshotBank(msgFile);
  for (const m of snapRes.messages) console[m.level](m.text);
  const res = snapRes.stop ? { code: snapRes.code, unpushed: '' } : await pushBank();
  return res;
}

export async function syncBank(msgFile = '') {
  if (!existsSync(BANK) || !isDir(BANK)) return runSyncSteps(msgFile);
  initCacheDir(BANK);
  const dir = syncLockDir(BANK);
  const token = await acquireSyncLock(dir);
  if (token === null) {
    console.error('bank sync: another sync is running, skipped');
    return { code: 0, unpushed: 'another sync is running' };
  }
  try { return await runSyncSteps(msgFile); } finally { releaseLock(dir, token); }
}

async function pushBank() {
  /** @param {string} line */
  const fail = line => { console.error(`bank sync: ${line}`); return { code: 0, unpushed: line }; };
  const ok = { code: 0, unpushed: '' };

  const branchRes = await runGit(['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = branchRes.stdout.trim();
  if (branchRes.status !== 0 || !branch) {
    return fail('cannot determine current branch, push skipped');
  }

  const remoteRes = await runGit(['remote', 'get-url', 'origin']);
  if (remoteRes.status !== 0 || !remoteRes.stdout.trim()) {
    console.log('bank sync: no remote, push skipped');
    return ok;
  }

  const fetchRes = await runGitNet(['fetch', '-q', 'origin', branch], 'fetch');
  if (fetchRes.status !== 0) {
    const fetchFail = () => fail((fetchRes.stderr || fetchRes.error?.message || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'fetch failed');
    if (fetchRes.timedOut) return fetchFail();
    const heads = await runGitNet(['ls-remote', '--heads', 'origin', branch], 'ls-remote');
    if (heads.status === 0 && !heads.stdout.trim()) {
      const firstRes = await runGitNet(['push', '-u', 'origin', branch], 'push');
      if (firstRes.status !== 0) return fail(firstLine(firstRes));
      console.log(`bank sync: pulled 0, pushed ${parseInt((await runGit(['rev-list', '--count', 'HEAD'])).stdout.trim(), 10) || 0}`);
      return ok;
    }
    return fetchFail();
  }

  const pulledRes = await runGit(['rev-list', '--count', `HEAD..origin/${branch}`]);
  if (pulledRes.status !== 0) {
    return fail((pulledRes.stderr || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'rev-list failed');
  }
  const pulled = parseInt(pulledRes.stdout.trim(), 10) || 0;

  const pushedRes = await runGit(['rev-list', '--count', `origin/${branch}..HEAD`]);
  if (pushedRes.status !== 0) {
    return fail((pushedRes.stderr || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'rev-list failed');
  }
  let pushed = parseInt(pushedRes.stdout.trim(), 10) || 0;

  if (pulled === 0 && pushed === 0) {
    console.log('bank sync: up to date');
    return ok;
  }

  if (pulled > 0) {
    const rebaseRes = await runGit(['rebase', '--autostash', `origin/${branch}`]);
    if (rebaseRes.status !== 0) {
      const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U']);
      const files = conflictRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      await runGit(['rebase', '--abort']);
      const errLine = (rebaseRes.stderr || rebaseRes.error?.message || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
      const blocking = files.length ? [] : (rebaseRes.stderr || '').split(/\r?\n/).filter(l => l.startsWith('\t')).map(s => s.trim()).filter(Boolean);
      if (blocking.length) return fail(`untracked files block rebase: ${blocking.join(', ')} (move or remove them)`);
      return fail(files.length ? `conflict in ${files.join(', ')}, aborted (resolve by hand)` : (errLine || 'conflict, aborted (resolve by hand)'));
    }
    const unmerged = (await runGit(['diff', '--name-only', '--diff-filter=U'])).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (unmerged.length) {
      const short = `${rebaseRes.stdout}\n${rebaseRes.stderr}`.match(/Created autostash: ([0-9a-f]+)/)?.[1];
      const sha = short ? (await runGit(['rev-parse', '--verify', `${short}^{commit}`])).stdout.trim() : '';
      return fail(`autostash conflict in ${unmerged.join(', ')}; rebased locally, not pushed; changes kept in stash ${sha ? `${sha} (resolve by hand, restore with git stash apply ${sha}; do not drop it)` : '(unknown, see git stash list) (resolve by hand)'}`);
    }
  }

  const repushedRes = await runGit(['rev-list', '--count', `origin/${branch}..HEAD`]);
  pushed = parseInt(repushedRes.stdout.trim(), 10) || 0;

  if (pushed > 0) {
    const pushRes = await runGitNet(['push', 'origin', branch], 'push');
    if (pushRes.status !== 0) {
      return fail((pushRes.stderr || pushRes.error?.message || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || 'push failed');
    }
  }

  console.log(`bank sync: pulled ${pulled}, pushed ${pushed}`);
  return ok;
}

export async function syncInBackground(msgFile = '') {
  await spawnBankBg(['sync', ...(msgFile ? ['--msg', msgFile] : [])], /** @type {Parameters<typeof spawnBankBg>[1]} */ (/** @type {unknown} */ ({ label: 'bank sync --bg', wait: true })));
}
