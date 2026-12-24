import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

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
export const writeJson = (f, o) => {
  mkdirSync(join(f, '..'), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(o, null, 1) + '\n');
    renameSync(tmp, f);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
};
