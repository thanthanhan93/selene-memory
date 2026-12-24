import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** @param {string} bank */
export const cacheRoot = bank => join(bank, '.cache');

/** @param {string} bank */
export function initCacheDir(bank) {
  const root = cacheRoot(bank), ignore = join(root, '.gitignore');
  mkdirSync(root, { recursive: true });
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}
