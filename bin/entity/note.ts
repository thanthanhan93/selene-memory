// Note entity: the one owner of knowledge note paths, invalid-fact rules and fact sources.
import { join } from 'node:path';
import { realpathSync, lstatSync } from 'node:fs';
import { bankDir } from '../infra/roots.ts';
import { mdsDeep } from '../infra/fs.ts';

export const notesRoot = (bank: string = bankDir()) => join(bank, 'knowledge');
const noteDir = (scope: string) => join(notesRoot(), scope);
export const overviewPath = (project: string) => join(noteDir(project), 'overview.md');
export const noteRel = (scope: string, f: string) => join('knowledge', scope, f);
export const isOverview = (f: string) => f === 'overview.md';

const invalidDate = (fm: Record<string, any> | null | undefined) => fm?.invalid_at;
export const isInvalid = (fm: Record<string, any> | null | undefined) => !!invalidDate(fm);

export const isInvalidFactLine = (line: string) => /(?:\(|;\s*)invalid_at:\s*\S/.test(line);

export function extractFactSource(line: string) {
  const idx = line.indexOf('(source:');
  if (idx < 0) return '';
  let depth = 1, quote = '', i = idx + 8;
  for (; i < line.length && depth > 0; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || (ch === "'" && (i === idx + 8 || /\s/.test(line[i - 1])))) {
      quote = ch;
    } else if (ch === '(') depth++;
    else if (ch === ')') depth--;
  }
  if (depth !== 0) return '';
  return line.slice(idx + 8, i - 1).replace(/;?\s*invalid_at:\s*\S+.*$/, '').trim();
}

export function factSources(body: string | undefined): string[] {
  if (!body) return [];
  const out: string[] = [];
  let fence = false;
  for (const l of String(body).split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const s = extractFactSource(l);
    if (s) out.push(s);
  }
  return out;
}

export function stripInvalidFacts(text: string) {
  const lines = String(text ?? '').split('\n');
  let inFm = lines[0] === '---', fmDone = !inFm, fence = false;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (i > 0 && inFm && !fmDone) { if (l === '---') fmDone = true; out.push(l); continue; }
    if (fmDone && /^\s*(```|~~~)/.test(l)) { fence = !fence; out.push(l); continue; }
    if (fmDone && !fence && isInvalidFactLine(l)) continue;
    out.push(l);
  }
  return out.join('\n');
}

export const fieldProblems = (rel: string, fm: Record<string, any> | null | undefined, keys: string[]): string[] => fm ? keys.filter(k => !fm[k]).map(k => `${rel}: missing frontmatter field '${k}'`) : [`${rel}: missing frontmatter`];

export const SUMMARY_MAX = 80;

export const summaryWarns = (rel: string, fm: Record<string, any> | null | undefined): string[] => typeof fm?.summary === 'string' && fm.summary.length > SUMMARY_MAX ? [`warn: ${rel}: summary ${fm.summary.length} chars, over ${SUMMARY_MAX} (one line)`] : [];

export function noteProblems(rel: string, fm: Record<string, any> | null | undefined, body?: string): string[] {
  if (!fm) return [`${rel}: missing frontmatter`];
  const needSource = !!fm.source || body === undefined || rel.endsWith('/overview.md') || factSources(body).length === 0;
  return fieldProblems(rel, fm, needSource ? ['source', 'created', 'summary'] : ['created', 'summary']);
}

export function knowledgeFiles(bank?: string): string[] {
  const root = notesRoot(bank), all = mdsDeep(root); if (!all.length) return [];
  const real = realpathSync(root);
  const isLink = (f: string) => { try { return lstatSync(join(root, f)).isSymbolicLink(); } catch { return false; } };
  const files = all.filter(f => !isLink(f)), seen = new Set(files.map(f => join(real, f))), out = [...files];
  for (const f of all.filter(isLink)) {
    let rp; try { rp = realpathSync(join(root, f)); } catch { continue; }
    if (seen.has(rp)) continue;
    seen.add(rp); out.push(f);
  }
  return out.sort();
}
