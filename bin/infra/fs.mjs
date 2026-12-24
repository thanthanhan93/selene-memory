import { readFileSync } from 'node:fs';
import { cfg } from './config.mjs';

const INDEX_W = 80;

/** @param {string | URL} f */
export const load2 = f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
/** @param {string} s @param {number} [n] */
export const clip = (s, n = INDEX_W) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
/** @param {string} s @param {number} [max] */
export const cap = (s, max = cfg('context.slice_max_chars')) => {
  if (s.length < max) return s;
  let n = max - 40;
  if (/[\ud800-\udbff]/.test(s[n - 1])) n--;
  return s.slice(0, n) + '\n[truncated to output cap]\n';
};
