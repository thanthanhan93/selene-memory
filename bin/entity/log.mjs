import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parse, setFm } from '../infra/frontmatter.mjs';

export const LOG_NAME_HEAD = String.raw`\d{4}-\d\d-\d\d-\d{4}-`;
export const LOG_NAME_HEAD_RE = new RegExp('^' + LOG_NAME_HEAD);
/** @param {string} f */
export const logSlug = f => f.replace(LOG_NAME_HEAD_RE, '').replace(/\.md$/, '');
/** @param {string} f */
export const logDate = f => (f.match(/^\d{4}-\d{2}-\d{2}/) || ['?'])[0];
/** @param {string} f */
export const logOpenMs = f => { const m = f.match(/^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)-/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : 0; };

/** @param {string} content @param {string} [iso] @param {Record<string, string>} [extra] */
export const setClosedFrontmatter = (content, iso = new Date().toISOString(), extra = {}) => setFm(content, { closed: iso, ...extra });
/** @param {string} file @param {string} [iso] */
export function closeLogFile(file, iso = new Date().toISOString()) {
  if (!file || !existsSync(file)) throw new Error(`file not found: ${file}`);
  writeFileSync(file, setClosedFrontmatter(readFileSync(file, 'utf8'), iso));
}
/** @param {string} c */
export const closedMs = c => Date.parse(parse(c).fm?.closed) || 0;
