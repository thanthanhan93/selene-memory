// Filesystem infra: safe paths, directory listings, atomic writes and text clipping helpers.
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync, chmodSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve, isAbsolute, sep } from 'node:path';
import { inRoot } from './roots.ts';
import { cfg } from './config.ts';
import { parse } from './frontmatter.ts';
import type { Frontmatter } from './frontmatter.ts';

const INDEX_W = 80;
export function safePath(root: string, rel: string): string | null {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || rel.split(/[\\/]/).some(s => s === '..')) return null;
  const base = resolve(root), full = resolve(base, rel);
  return full.startsWith(base + sep) ? full : null;
}
export const mds = (d: string) => existsSync(d) ? readdirSync(d).filter(f => f.endsWith('.md')).sort() : [];

export const filesDeep = (d: string, { soft = false, keep = () => true, rel = '', root = d }: { soft?: boolean; keep?: (rel: string) => boolean; rel?: string; root?: string } = {}): string[] => {
  if (!existsSync(d)) return [];
  let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch (e) { if (soft) return []; throw e; }
  return ents.flatMap(e => e.isDirectory() ? filesDeep(join(d, e.name), { soft, keep, rel: `${rel}${e.name}/`, root }) : keep(rel + e.name) && inRoot(root, join(d, e.name)) ? [rel + e.name] : []).sort();
};
export const mdsDeep = (d: string, { soft = false }: { soft?: boolean } = {}) => filesDeep(d, { soft, keep: f => f.endsWith('.md') });
export const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
export const dirs = (d: string) => existsSync(d) ? readdirSync(d).filter(f => isDir(join(d, f))) : [];
export const load2 = (f: string | URL) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
export const load = (file: string): Frontmatter | null => { try { return parse(readFileSync(file, 'utf8')); } catch (e) { const err = e as NodeJS.ErrnoException; console.error(`bank: skipped ${file}: ${err.code || err.message}`); return null; } };
export const clip = (s: string, n: number = INDEX_W) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
export const cap = (s: string, max: number = cfg('context.slice_max_chars')) => {
  if (s.length < max) return s;
  let n = max - 40;
  if (/[\ud800-\udbff]/.test(s[n - 1])) n--;
  return s.slice(0, n) + '\n[truncated to output cap]\n';
};
export function writeAtomic(file: string, content: string, { mode }: { mode?: number } = {}): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
export function realOrSelf(p: string): string {
  if (!p) return p;
  try { return realpathSync(p); } catch {}
  const tail: string[] = [];
  let cur = resolve(p);
  while (true) {
    try { return join(realpathSync(cur), ...tail); } catch {}
    const parent = dirname(cur);
    if (parent === cur) return p;
    tail.unshift(basename(cur));
    cur = parent;
  }
}
export const underDir = (p: string, dir: string) => (realOrSelf(p) + sep).startsWith(realOrSelf(dir) + sep);
