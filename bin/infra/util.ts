// Util infra: one-line text clipping and JSON read/write helpers.
import { readFileSync } from 'node:fs';
import { writeAtomic } from './fs.ts';

export const one = (s: unknown) => String(s).replace(/\s+/g, ' ').trim();
export const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const readJson = (f: string | URL): unknown => JSON.parse(readFileSync(f, 'utf8'));
export const tryJson = (f: string | URL): unknown => {
  try { return readJson(f); }
  catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') console.error(`bank: ${f}: ${err?.message}`);
    return null;
  }
};
export const writeJson = (f: string, o: unknown) => writeAtomic(f, JSON.stringify(o, null, 1) + '\n');
