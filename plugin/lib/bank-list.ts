import { realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bankDir, inRoot } from '../../bin/infra/roots.ts';
import { filesDeep, load2, safePath } from '../../bin/infra/fs.ts';
import { parse } from '../../bin/infra/frontmatter.ts';
import { groupsRoot, mePath } from '../../bin/entity/group-memory.ts';
import { knowledgeFiles, notesRoot } from '../../bin/entity/note.ts';
import { groupOfProject } from './groups.ts';
import type { BankFileKind } from '../protocol.ts';

export const SERVED = ['groups', 'knowledge'];
const DATA = /\.(md|json|jsonl)$/;
const GLOBAL = 'global';
const MAX_PATH = 300;

interface BankFile {
  path: string;
  kind: BankFileKind;
  group: string;
  repo: string;
  name: string;
}

interface ListedBankFile extends BankFile {
  mtimeMs: number;
  size: number;
}

function groupOfRepo(repo: string): string {
  return repo === GLOBAL ? '' : groupOfProject(repo);
}

export function describePath(path: unknown): BankFile | null {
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

export function listBankFiles(): ListedBankFile[] {
  const rels = [
    ...(inRoot(bankDir(), mePath(bankDir())) ? ['me.md'] : []),
    ...filesDeep(groupsRoot(bankDir()), { soft: true, keep: f => DATA.test(f) }).map(f => `groups/${f}`),
    ...knowledgeFiles(bankDir()).map(f => `knowledge/${f}`),
  ];
  return rels.flatMap(rel => {
    const d = describePath(rel);
    if (!d) return [];
    try {
      const s = statSync(join(bankDir(), rel));
      return [{ ...d, mtimeMs: s.mtimeMs, size: s.size }];
    } catch { return []; }
  });
}

export function locatePath(path: string): string | null {
  const top = path.split('/')[0];
  const me = top === 'me.md';
  const root = me ? realpathSync(bankDir()) : realpathSync(top === 'groups' ? groupsRoot(bankDir()) : notesRoot(bankDir()));
  const full = safePath(root, me ? 'me.md' : path.slice(top.length + 1));
  return full && inRoot(root, full) && inRoot(bankDir(), full) ? full : null;
}

export function readBankFile(path: string): { fm: Record<string, any>; body: string; text: string } {
  const text = load2(join(bankDir(), path));
  if (!path.endsWith('.md')) return { fm: {}, body: text, text };
  const { fm, body = '' } = parse(text);
  return { fm: fm ?? {}, body, text };
}

export function dayOf(ms: number): string {
  const d = new Date(ms), two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
