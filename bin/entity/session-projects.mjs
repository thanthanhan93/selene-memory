import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { project } from '../infra/git.mjs';
import { tryJson, writeJson } from '../infra/util.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';
import { isValidHandle } from './role-map.mjs';

/** @param {NodeJS.ProcessEnv} [env] */
export const sessionKey = (env = process.env) => {
  const raw = String(env.ORCA_AGENT_SESSION_ID || '').trim();
  return isValidHandle(raw) ? raw : '';
};

export const sessionProjectsDir = (bank = BANK) => join(cacheRoot(bank), 'session-projects');

/** @param {string} key @param {string} [bank] */
export const sessionProjectsPath = (key, bank = BANK) => (isValidHandle(key) ? join(sessionProjectsDir(bank), `${key}.json`) : '');

/** @param {string} key @param {string} [bank] */
export function readSessionProjects(key, bank = BANK) {
  const file = sessionProjectsPath(key, bank);
  if (!file) return null;
  const v = tryJson(file);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  /** @type {{ name: string, path: string }[]} */
  const projects = Array.isArray(v.projects)
    ? v.projects
        .filter((/** @type {any} */ p) => p && typeof p === 'object' && typeof p.name === 'string' && p.name && typeof p.path === 'string')
        .map((/** @type {{ name: string, path: string }} */ p) => ({ name: p.name, path: p.path }))
    : [];
  return {
    key: typeof v.key === 'string' && v.key ? v.key : key,
    projects,
    updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
  };
}

/** @param {string} key @param {{ name: string, path: string }} entry @param {string} [bank] @param {{ now?: number }} [opts] */
export function addSessionProject(key, { name, path }, bank = BANK, { now = Date.now() } = {}) {
  if (!isValidHandle(key)) throw new Error(`invalid session key: ${String(key || '')}`);
  if (!name || typeof name !== 'string') throw new Error('project name required');
  if (!path || typeof path !== 'string') throw new Error('project path required');
  initCacheDir(bank);
  const existing = readSessionProjects(key, bank);
  const projects = existing ? [...existing.projects] : [];
  const idx = projects.findIndex(p => p.name === name);
  if (idx >= 0) {
    if (projects[idx].path === path && existing) return existing;
    projects[idx] = { name, path };
  } else {
    projects.push({ name, path });
  }
  const next = { key, projects, updatedAt: new Date(now).toISOString() };
  writeJson(sessionProjectsPath(key, bank), next);
  return next;
}

/** @param {{ bank?: string, env?: NodeJS.ProcessEnv, fallback?: () => string }} [opts] @returns {string[]} */
export function sessionProjects({ bank = BANK, env = process.env, fallback = project } = {}) {
  const key = sessionKey(env);
  if (key) {
    const data = readSessionProjects(key, bank);
    if (data && data.projects.length) return [...new Set(data.projects.map(p => p.name))];
  }
  const p = fallback();
  return p ? [p] : [];
}

/** @param {string} [cwd] @param {{ bank?: string, env?: NodeJS.ProcessEnv, fallback?: (cwd?: string) => string }} [opts] @returns {{ name: string, path: string, fromSession: boolean }} */
export function defaultProjectTarget(cwd = process.cwd(), { bank = BANK, env = process.env, fallback = project } = {}) {
  const p = fallback(cwd);
  if (p) return { name: p, path: cwd, fromSession: false };
  const key = sessionKey(env);
  if (!key) return { name: '', path: '', fromSession: false };
  const first = readSessionProjects(key, bank)?.projects[0];
  return first ? { name: first.name, path: first.path, fromSession: true } : { name: '', path: '', fromSession: false };
}

/** @param {string} [cwd] @param {{ bank?: string, env?: NodeJS.ProcessEnv, fallback?: (cwd?: string) => string }} [opts] @returns {string} */
export function defaultProject(cwd = process.cwd(), opts = {}) {
  return defaultProjectTarget(cwd, opts).name;
}
