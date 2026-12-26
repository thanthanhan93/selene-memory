// Git infra: runs git with config timeouts, reports failures and probes repo state.
import { basename, dirname, resolve, sep } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { cfg } from './config.mjs';

export const gitMs = () => cfg('timeouts.git_ms');
export const gitLongMs = () => cfg('timeouts.git_long_ms');

/** @param {string} dir @returns {string} */
function realDir(dir) {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}
/** @param {string} root @param {string} cwd @returns {boolean} */
function insideDir(root, cwd) {
  return cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep);
}
/** @param {string} dir @returns {boolean | null} */
function procGitIn(dir) {
  const root = realDir(dir);
  let pids;
  try { pids = readdirSync('/proc'); } catch { return null; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let comm = '';
    try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT') continue; return null; }
    if (!comm.startsWith('git')) continue;
    let cwd = '';
    try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT') continue; return null; }
    if (insideDir(root, cwd)) return true;
  }
  return false;
}
/** lsof ORs its selections unless `-a` is given, and exits 1 both for "no match" (silent) and for a failure (message on stderr). @param {string} dir @returns {boolean | null} */
function lsofGitIn(dir) {
  const root = realDir(dir);
  const lsof = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
  const r = spawnSync(lsof, ['-w', '-a', '-c', 'git', '-d', 'cwd', '-Fpn'], { encoding: 'utf8', timeout: gitLongMs(), stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status === null || (r.status !== 0 && r.stderr.trim())) return null;
  for (const line of (r.stdout || '').split('\n')) if (line.startsWith('n') && insideDir(root, line.slice(1))) return true;
  return false;
}
/** Reports whether a git process works in `dir`: true, false, or null when the probe failed or timed out. @param {string} dir @returns {boolean | null} */
export const gitProcessIn = dir => process.platform === 'linux' ? procGitIn(dir) : lsofGitIn(dir);

/** Runs git and reports failure instead of swallowing it; same arguments and options as git(). */
/** @param {...unknown} a */
export const gitChecked = (...a) => {
  const o = typeof a.at(-1) === 'object' && a.at(-1) !== null && !Array.isArray(a.at(-1)) ? /** @type {{ cwd?: string, long?: boolean }} */ (a.pop()) : {};
  try { return { ok: true, out: execFileSync('git', /** @type {string[]} */ (a), { cwd: o.cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: o.long ? gitLongMs() : gitMs(), maxBuffer: 1 << 26 }).trim() }; } catch { return { ok: false, out: '' }; }
};
/** @param {...unknown} a */
export const git = (...a) => gitChecked(...a).out;
/** @param {string} [cwd] */
export const branch = (cwd) => { const b = git('symbolic-ref', '--short', '-q', 'HEAD', { cwd }); return b && !b.split('/').includes('..') ? b : ''; };
/** @param {string} [cwd] */
export const project = cwd => {
  const g = git('rev-parse', '--path-format=absolute', '--git-common-dir', { cwd }); if (!g) return '';
  if (g.includes('/.git/modules/')) return basename(g);
  return basename(g) === '.git' ? basename(dirname(g)) : basename(g).replace(/\.git$/, '');
};
/** @param {string} [cwd] */
export const repoRoot = cwd => {
  const g = git('rev-parse', '--path-format=absolute', '--git-common-dir', { cwd }); if (!g) return '';
  return dirname(g);
};

/** @param {string} gitDir */
export const worktrees = gitDir => {
  if (!gitDir) return null;
  const out = git('worktree', 'list', '--porcelain', { cwd: gitDir });
  if (!out) return null;
  const tips = new Map();
  for (const l of git('for-each-ref', '--format=%(refname:short) %(committerdate:unix)', 'refs/heads', { cwd: gitDir }).split('\n')) {
    const i = l.lastIndexOf(' '); if (i > 0) tips.set(l.slice(0, i), Number(l.slice(i + 1)) * 1000 || 0);
  }
  /** @type {{ path: string, branch: string, main: boolean, commitMs: number }[]} */
  const res = [];
  out.split('\n\n').forEach((blk, idx) => {
    let path = '', br = '', bare = false;
    for (const l of blk.split('\n')) {
      if (l.startsWith('worktree ')) path = l.slice(9);
      else if (l.startsWith('branch ')) br = l.slice(7).replace(/^refs\/heads\//, '');
      else if (l === 'bare') bare = true;
    }
    if (path && !bare) res.push({ path, branch: br, main: idx === 0, commitMs: tips.get(br) ?? 0 });
  });
  return res;
};
