import { join } from 'node:path';
import { realpathSync, lstatSync } from 'node:fs';
import { BANK } from '../infra/roots.mjs';
import { mdsDeep } from '../infra/fs.mjs';

export const notesRoot = (bank = BANK) => join(bank, 'knowledge');
/** @param {string} scope */
export const noteDir = scope => join(notesRoot(), scope);
/** @param {string} scope @param {string} f */
export const noteRel = (scope, f) => join('knowledge', scope, f);
/** @param {string} f */
export const isOverview = f => f === 'overview.md';

/** @param {Record<string, any> | null | undefined} fm */
export const invalidDate = fm => fm?.invalid_at;
/** @param {Record<string, any> | null | undefined} fm */
export const isInvalid = fm => !!invalidDate(fm);

/** @param {string} line */
export const isInvalidFactLine = line => /(?:\(|;\s*)invalid_at:\s*\S/.test(line);

/** @param {string} line */
export function extractFactSource(line) {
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

/** @param {string | undefined} body */
export function factSources(body) {
  if (!body) return [];
  const out = [];
  let fence = false;
  for (const l of String(body).split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const s = extractFactSource(l);
    if (s) out.push(s);
  }
  return out;
}

/** @param {string} text */
export function stripInvalidFacts(text) {
  const lines = String(text ?? '').split('\n');
  let inFm = lines[0] === '---', fmDone = !inFm, fence = false;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (i > 0 && inFm && !fmDone) { if (l === '---') fmDone = true; out.push(l); continue; }
    if (fmDone && /^\s*(```|~~~)/.test(l)) { fence = !fence; out.push(l); continue; }
    if (fmDone && !fence && isInvalidFactLine(l)) continue;
    out.push(l);
  }
  return out.join('\n');
}

/** @param {string} rel @param {Record<string, any> | null | undefined} fm @param {string[]} keys */
export const fieldProblems = (rel, fm, keys) => fm ? keys.filter(k => !fm[k]).map(k => `${rel}: missing frontmatter field '${k}'`) : [`${rel}: missing frontmatter`];

export const SUMMARY_MAX = 80;

/** @param {string} rel @param {Record<string, any> | null | undefined} fm */
export const summaryWarns = (rel, fm) => typeof fm?.summary === 'string' && fm.summary.length > SUMMARY_MAX ? [`warn: ${rel}: summary ${fm.summary.length} chars, over ${SUMMARY_MAX} (one line)`] : [];

/** @param {string} rel */
const isOverviewRel = rel => rel === 'overview.md' || rel.endsWith('/overview.md');
/** @param {string} line */
const isHeading = line => /^ {0,3}#{1,6}(\s|$)/.test(line);
/** @param {string | undefined} body */
function isInvalidationOnly(body) {
  if (body === undefined) return false;
  return body.split('\n').some(isInvalidFactLine) && stripInvalidFacts(body).split('\n').every(l => !l.trim() || isHeading(l));
}

/** @param {string} rel @param {Record<string, any> | null | undefined} fm @param {string} [body] */
export function noteProblems(rel, fm, body) {
  if (!fm) return [`${rel}: missing frontmatter`];
  const needSource = !isOverviewRel(rel) && !isInvalidationOnly(body) && factSources(body).length === 0;
  return fieldProblems(rel, fm, needSource ? ['source', 'created', 'summary'] : ['created', 'summary']);
}

/** @param {string} [bank] */
export function knowledgeFiles(bank) {
  const root = notesRoot(bank), all = mdsDeep(root); if (!all.length) return [];
  const real = realpathSync(root);
  /** @param {string} f */
  const isLink = f => { try { return lstatSync(join(root, f)).isSymbolicLink(); } catch { return false; } };
  const files = all.filter(f => !isLink(f)), seen = new Set(files.map(f => join(real, f))), out = [...files];
  for (const f of all.filter(isLink)) {
    let rp; try { rp = realpathSync(join(root, f)); } catch { continue; }
    if (seen.has(rp)) continue;
    seen.add(rp); out.push(f);
  }
  return out.sort();
}
