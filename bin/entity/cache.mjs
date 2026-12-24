import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** @param {string} bank */
export const cacheRoot = bank => join(bank, '.cache');
/** @param {string} bank */
export const dbPath = bank => join(cacheRoot(bank), 'bank.db');

/** @param {string} bank @param {{ ignoreGitignoreError?: boolean }} [opts] */
export function initCacheDir(bank, { ignoreGitignoreError = false } = {}) {
  const root = cacheRoot(bank), ignore = join(root, '.gitignore');
  mkdirSync(root, { recursive: true });
  if (existsSync(ignore)) return;
  if (ignoreGitignoreError) { try { writeFileSync(ignore, '*\n'); } catch { } }
  else writeFileSync(ignore, '*\n');
}
