import { mkdirSync, writeFileSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/** @param {string} bank */
export const cacheRoot = bank => join(bank, '.cache');
/** @param {string} bank */
export const dbPath = bank => join(cacheRoot(bank), 'bank.db');

/** @param {string} bank @param {{ ignoreGitignoreError?: boolean }} [opts] */
export function initCacheDir(bank, { ignoreGitignoreError = false } = {}) {
  const root = cacheRoot(bank), ignore = join(root, '.gitignore');
  if (!existsSync(bank)) throw new Error(`no bank at ${bank}`);
  mkdirSync(root, { recursive: true });
  if (existsSync(ignore)) return;
  if (ignoreGitignoreError) { try { writeFileSync(ignore, '*\n'); } catch { } }
  else writeFileSync(ignore, '*\n');
}

/** @param {string} proj @param {string} id */
export const syncKey = (proj, id) => `${proj}/${id}`;
/** @param {string} bank */
export const syncCachePath = bank => join(cacheRoot(bank), 'backlog-sync.json');

/** @param {string} bank */
export function readSyncCache(bank) {
  let out = {};
  const f = syncCachePath(bank);
  try {
    const v = JSON.parse(readFileSync(f, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) out = v;
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err?.code !== 'ENOENT') console.error(`bank: ${f}: ${err.message}`);
  }
  return out;
}

/** @param {string} bank @param {Record<string, any>} obj */
export function writeSyncCache(bank, obj) {
  initCacheDir(bank);
  const path = syncCachePath(bank), tmpPath = `${path}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(obj, null, 1) + '\n');
  renameSync(tmpPath, path);
}
