// GitHub CLI infra: queries PRs by head, default branch and PR CI state.
import { execFileSync } from 'node:child_process';
import { cfg } from './config.mjs';

const ghMs = () => cfg('timeouts.gh_ms');

/** @param {string} cwd @param {string[]} args @param {number} [timeout] */
const ghJson = (cwd, args, timeout = ghMs()) => {
  let out;
  try { out = JSON.parse(execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 1 << 28 })); } catch {}
  return out;
};

/** @param {string} cwd @param {string} branch */
export const prsByHead = (cwd, branch) => {
  const fail = { ok: false, prs: [] };
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) return fail;
  const j = ghJson(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,baseRefName,mergedAt']);
  if (!Array.isArray(j)) return fail;
  return { ok: true, prs: j.map(({ number, state, baseRefName, mergedAt }) => ({ number, state, baseRefName, mergedAt })) };
};

/** @param {string} cwd */
export const defaultBranch = (cwd) => {
  const name = ghJson(cwd, ['repo', 'view', '--json', 'defaultBranchRef'])?.defaultBranchRef?.name;
  return typeof name === 'string' && name ? { ok: true, name } : { ok: false };
};

/** @typedef {'no-run' | 'failed' | 'pending' | 'green'} CiState */

/** @param {{ name?: string, context?: string, status?: string | null, conclusion?: string | null, state?: string | null, completedAt?: string | null }} c */
const normalizeCheck = (c) => {
  if (c.status != null || c.conclusion != null) {
    return { name: c.name ?? '', status: c.status ?? null, conclusion: c.conclusion ?? null, completedAt: c.completedAt ?? null };
  }
  const st = c.state;
  const status = st === 'PENDING' || st === 'EXPECTED' ? 'IN_PROGRESS' : 'COMPLETED';
  const conclusion = st === 'SUCCESS' ? 'SUCCESS' : (st === 'FAILURE' || st === 'ERROR' ? 'FAILURE' : null);
  return { name: c.context ?? c.name ?? '', status, conclusion, completedAt: c.completedAt ?? null };
};

/** @param {Array<{ status: string | null, conclusion: string | null }>} rollup @returns {CiState} */
const classifyChecks = (rollup) => {
  if (!rollup.length) return 'no-run';
  if (rollup.some(c => c.conclusion === 'FAILURE' || c.conclusion === 'TIMED_OUT' || c.conclusion === 'CANCELLED')) return 'failed';
  if (rollup.some(c => c.status === 'QUEUED' || c.status === 'IN_PROGRESS' || (c.status && c.status !== 'COMPLETED'))) return 'pending';
  if (rollup.every(c => c.conclusion === 'SKIPPED' || c.conclusion === 'NEUTRAL' || c.conclusion === 'STARTUP_FAILURE')) return 'no-run';
  if (rollup.some(c => c.conclusion === 'SUCCESS') && rollup.every(c => c.status === 'COMPLETED' && (c.conclusion === 'SUCCESS' || c.conclusion === 'SKIPPED' || c.conclusion === 'NEUTRAL'))) return 'green';
  return 'failed';
};

/** @param {string} cwd @param {number} number */
export const prCi = (cwd, number) => {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) return { ok: false };
  const j = ghJson(cwd, ['pr', 'view', String(n), '--json', 'statusCheckRollup,headRefOid,commits']);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false };
  /** @type {Array<{ name?: string, context?: string, status?: string | null, conclusion?: string | null, state?: string | null, completedAt?: string | null }>} */
  const rawRollup = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [];
  const checks = rawRollup.map(normalizeCheck);
  /** @type {Array<{ committedDate?: string | null }>} */
  const commits = Array.isArray(j.commits) ? j.commits : [];
  const state = classifyChecks(checks);
  const headSha = typeof j.headRefOid === 'string' && j.headRefOid ? j.headRefOid : null;
  const pushAt = commits.length && typeof commits[commits.length - 1]?.committedDate === 'string'
    ? /** @type {string} */ (commits[commits.length - 1].committedDate)
    : null;
  let greenAt = /** @type {string | null} */ (null);
  if (state === 'green') {
    let bestMs = -Infinity;
    for (const c of checks) {
      if (c.conclusion !== 'SUCCESS' || typeof c.completedAt !== 'string') continue;
      const ms = Date.parse(c.completedAt);
      if (Number.isFinite(ms) && ms > bestMs) { bestMs = ms; greenAt = c.completedAt; }
    }
  }
  return { ok: true, state, checks, headSha, pushAt, greenAt };
};
