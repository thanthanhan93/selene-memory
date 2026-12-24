import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { cfg } from './config.mjs';

export const gitMs = () => cfg('timeouts.git_ms');

/** @param {...unknown} a */
export const gitChecked = (...a) => {
  const o = typeof a.at(-1) === 'object' && a.at(-1) !== null && !Array.isArray(a.at(-1)) ? /** @type {{ cwd?: string }} */ (a.pop()) : {};
  try { return { ok: true, out: execFileSync('git', /** @type {string[]} */ (a), { cwd: o.cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: gitMs(), maxBuffer: 1 << 26 }).trim() }; } catch { return { ok: false, out: '' }; }
};
/** @param {...unknown} a */
export const git = (...a) => gitChecked(...a).out;
/** @param {string} [cwd] */
export const repoRoot = cwd => {
  const g = git('rev-parse', '--path-format=absolute', '--git-common-dir', { cwd }); if (!g) return '';
  return dirname(g);
};
