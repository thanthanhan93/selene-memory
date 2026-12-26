// Filesystem infra: safe paths, directory listings, atomic writes and text clipping helpers.
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync, chmodSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve, isAbsolute, sep } from 'node:path';
import { inRoot } from './roots.mjs';
import { cfg } from './config.mjs';
import { parse } from './frontmatter.mjs';

const INDEX_W = 80;
/** @param {string} root @param {string} rel */
export function safePath(root, rel) {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || rel.split(/[\\/]/).some(s => s === '..')) return null;
  const base = resolve(root), full = resolve(base, rel);
  return full.startsWith(base + sep) ? full : null;
}
/** @param {string} d */
export const mds = d => existsSync(d) ? readdirSync(d).filter(f => f.endsWith('.md')).sort() : [];

/** @returns {string[]} @param {string} d @param {{ soft?: boolean, keep?: (rel: string) => boolean, rel?: string, root?: string }} [opts] */
export const filesDeep = (d, { soft = false, keep = () => true, rel = '', root = d } = {}) => {
  if (!existsSync(d)) return [];
  let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch (e) { if (soft) return []; throw e; }
  return ents.flatMap(e => e.isDirectory() ? filesDeep(join(d, e.name), { soft, keep, rel: `${rel}${e.name}/`, root }) : keep(rel + e.name) && inRoot(root, join(d, e.name)) ? [rel + e.name] : []).sort();
};
/** @param {string} d */
export const mdsDeep = (d, { soft = false } = {}) => filesDeep(d, { soft, keep: f => f.endsWith('.md') });
/** @param {string} p */
export const isDir = p => { try { return statSync(p).isDirectory(); } catch { return false; } };
/** @param {string} d */
export const dirs = d => existsSync(d) ? readdirSync(d).filter(f => isDir(join(d, f))) : [];
/** @param {string | URL} f */
export const load2 = f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
/** @param {string} file */
export const load = file => { try { return parse(readFileSync(file, 'utf8')); } catch (e) { const err = /** @type {NodeJS.ErrnoException} */ (e); console.error(`bank: skipped ${file}: ${err.code || err.message}`); return null; } };
/** @param {string} s @param {number} [n] */
export const clip = (s, n = INDEX_W) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
/** @param {string} s @param {number} [max] */
export const cap = (s, max = cfg('context.slice_max_chars')) => {
  if (s.length < max) return s;
  let n = max - 40;
  if (/[\ud800-\udbff]/.test(s[n - 1])) n--;
  return s.slice(0, n) + '\n[truncated to output cap]\n';
};
/** @param {string} file @param {string} content @param {{ mode?: number }} [opts] */
export function writeAtomic(file, content, { mode } = {}) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
/** @param {string} p */
export function realOrSelf(p) {
  if (!p) return p;
  try { return realpathSync(p); } catch {}
  const tail = [];
  let cur = resolve(p);
  while (true) {
    try { return join(realpathSync(cur), ...tail); } catch {}
    const parent = dirname(cur);
    if (parent === cur) return p;
    tail.unshift(basename(cur));
    cur = parent;
  }
}
/** @param {string} p @param {string} dir */
export const underDir = (p, dir) => (realOrSelf(p) + sep).startsWith(realOrSelf(dir) + sep);
