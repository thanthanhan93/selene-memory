import { realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { BANK, inRoot } from '../../bin/infra/roots.mjs';
import { filesDeep, load2, safePath } from '../../bin/infra/fs.mjs';
import { parse } from '../../bin/infra/frontmatter.mjs';
import { groupsRoot, mePath } from '../../bin/entity/group-memory.mjs';
import { knowledgeFiles, notesRoot } from '../../bin/entity/note.mjs';
import { groupOfProject } from './groups.mjs';

export const SERVED = ['groups', 'knowledge'];
const DATA = /\.(md|json|jsonl)$/;
const GLOBAL = 'global';
const MAX_PATH = 300;

/**
 * @typedef {{ path: string, kind: 'me' | 'guide' | 'howto' | 'gfile' | 'knowledge', group: string, repo: string, name: string }} BankFile
 * Where a path sits in the served folders, or null when it is not a file the Bank view lists.
 * @param {unknown} path @returns {BankFile | null}
 */
export function describePath(path) {
  if (typeof path !== 'string' || !path || path.length > MAX_PATH || /[\0\\]/.test(path)) return null;
  if (path === 'me.md') return { path, kind: 'me', group: '', repo: '', name: 'me' };
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..') || parts.length < 3 || !SERVED.includes(parts[0]) || !DATA.test(path)) return null;
  if (parts[0] === 'groups' && parts[1] === 'learn') return null;
  const name = basename(path).replace(DATA, '');
  if (parts[0] === 'knowledge') return path.endsWith('.md') ? { path, kind: 'knowledge', group: groupOfRepo(parts[1]), repo: parts[1], name } : null;
  const kind = parts.length === 3 && parts[2] === 'guide.md' ? 'guide' : parts.length === 4 && parts[2] === 'howto' && path.endsWith('.md') ? 'howto' : 'gfile';
  return { path, kind, group: parts[1], repo: '', name };
}

/** @param {string} repo */
function groupOfRepo(repo) {
  return repo === GLOBAL ? '' : groupOfProject(repo);
}

/** Every file of the served folders that stays inside its folder, with its size and change time. */
export function listBankFiles() {
  const rels = [
    ...(inRoot(BANK, mePath(BANK)) ? ['me.md'] : []),
    ...filesDeep(groupsRoot(BANK), { soft: true, keep: f => DATA.test(f) }).map(f => `groups/${f}`),
    ...knowledgeFiles(BANK).map(f => `knowledge/${f}`),
  ];
  return rels.flatMap(rel => {
    const d = describePath(rel);
    if (!d) return [];
    try {
      const s = statSync(join(BANK, rel));
      return [{ ...d, mtimeMs: s.mtimeMs, size: s.size }];
    } catch { return []; }
  });
}

/** The absolute path a served path resolves to inside its folder and the bank, or null. @param {string} path */
export function locatePath(path) {
  const top = path.split('/')[0];
  const me = top === 'me.md';
  const root = me ? realpathSync(BANK) : realpathSync(top === 'groups' ? groupsRoot(BANK) : notesRoot(BANK));
  const full = safePath(root, me ? 'me.md' : path.slice(top.length + 1));
  return full && inRoot(root, full) && inRoot(BANK, full) ? full : null;
}

/** @param {string} path @returns {{ fm: Record<string, any>, body: string, text: string }} */
export function readBankFile(path) {
  const text = load2(join(BANK, path));
  if (!path.endsWith('.md')) return { fm: {}, body: text, text };
  const { fm, body = '' } = parse(text);
  return { fm: fm ?? {}, body, text };
}

/** @param {number} ms */
export function dayOf(ms) {
  const d = new Date(ms), two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
