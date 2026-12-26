// Util infra: one-line text clipping and JSON read/write helpers.
import { readFileSync } from 'node:fs';
import { writeAtomic } from './fs.mjs';

/** @param {unknown} s */
export const one = s => String(s).replace(/\s+/g, ' ').trim();
/** @param {string | URL} f */
export const readJson = f => JSON.parse(readFileSync(f, 'utf8'));
/** @param {string | URL} f */
export const tryJson = f => {
  try { return readJson(f); }
  catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') console.error(`bank: ${f}: ${err?.message}`);
    return null;
  }
};
/** @param {string} f @param {unknown} o */
export const writeJson = (f, o) => writeAtomic(f, JSON.stringify(o, null, 1) + '\n');
