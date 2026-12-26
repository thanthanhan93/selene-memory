// Cache entity: the one owner of the bank .cache folder, its gitignore and the backlog sync cache.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from '../infra/fs.ts';

export const cacheRoot = (bank: string) => join(bank, '.cache');
export const dbPath = (bank: string) => join(cacheRoot(bank), 'bank.db');

export function initCacheDir(bank: string, { ignoreGitignoreError = false }: { ignoreGitignoreError?: boolean } = {}) {
  const root = cacheRoot(bank), ignore = join(root, '.gitignore');
  if (!existsSync(bank)) throw new Error(`no bank at ${bank}`);
  mkdirSync(root, { recursive: true });
  if (existsSync(ignore)) return;
  if (ignoreGitignoreError) { try { writeFileSync(ignore, '*\n'); } catch { } }
  else writeFileSync(ignore, '*\n');
}

export const syncKey = (proj: string, id: string) => `${proj}/${id}`;
export const syncCachePath = (bank: string) => join(cacheRoot(bank), 'backlog-sync.json');

export function readSyncCache(bank: string) {
  let out: Record<string, any> = {};
  const f = syncCachePath(bank);
  try {
    const v = JSON.parse(readFileSync(f, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) out = v;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code !== 'ENOENT') console.error(`bank: ${f}: ${err.message}`);
  }
  return out;
}

export function writeSyncCache(bank: string, obj: Record<string, any>) {
  initCacheDir(bank);
  writeAtomic(syncCachePath(bank), JSON.stringify(obj, null, 1) + '\n');
}
