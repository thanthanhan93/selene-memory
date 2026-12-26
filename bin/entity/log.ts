// Session log entity: the one owner of log file names, frontmatter close stamps and open/closed times.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parse, setFm } from '../infra/frontmatter.ts';

const LOG_NAME_HEAD = String.raw`\d{4}-\d\d-\d\d-\d{4}-`;
export const LOG_NAME_HEAD_RE = new RegExp('^' + LOG_NAME_HEAD);
export const logSlug = (f: string) => f.replace(LOG_NAME_HEAD_RE, '').replace(/\.md$/, '');
export const logOpenMs = (f: string) => { const m = f.match(/^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)-/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : 0; };

export const setClosedFrontmatter = (content: string, iso: string = new Date().toISOString(), extra: Record<string, string> = {}) => setFm(content, { closed: iso, ...extra });
export function closeLogFile(file: string, iso: string = new Date().toISOString()) {
  if (!file || !existsSync(file)) throw new Error(`file not found: ${file}`);
  writeFileSync(file, setClosedFrontmatter(readFileSync(file, 'utf8'), iso));
}
export const closedMs = (c: string) => Date.parse(parse(c).fm?.closed) || 0;
