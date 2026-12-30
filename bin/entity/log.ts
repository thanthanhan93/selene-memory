// Session log entity: the one owner of log file names, frontmatter close stamps, open/closed times and handoff sections.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FM_RE, parse, setFm } from '../infra/frontmatter.ts';
import { homeDir } from '../infra/roots.ts';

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

export interface CodeState {
  branch: string;
  commit: string;
  worktree: string;
  uncommitted: string[];
  unpushed: string;
}

export const LOG_HEADINGS = ['Done', 'Failures', 'Lessons', 'Facts', 'Open', 'Handoff'] as const;
const REQUIRED_HANDOFF_GROUPS = ['Settled', 'Pending', 'Next'] as const;
const PLAIN_SECTION_RE = new RegExp(`^(?:${LOG_HEADINGS.join('|')}):\\s*$`);
const HANDOFF_HEAD_RE = /^(#+\s+)?Handoff:?(\s|$)/i;
const MD_HEAD_RE = /^(#+)\s+/;
const GROUP_LINE_RE = /^(?:[-*]\s+|#+\s+)?(?:\*\*(Settled|Pending|Next):?\*\*|(Settled|Pending|Next)(?::|\s*$))/i;
const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;
const FILE_URL_RE = /file:\/\/[^\s)\]>`,;]+/g;
const IGNORED_SCHEME_RE = /^(?:https?:|mailto:|conversation:)/i;
const CODE_STATE_HEAD_RE = /^[-*]\s+\*\*Code state\*\*/i;

export function handoffBounds(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex(l => HANDOFF_HEAD_RE.test(l.trim()));
  if (start < 0) return null;
  const mdHead = lines[start].trim().match(MD_HEAD_RE);
  const headLevel = mdHead ? mdHead[1].length : 0;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (PLAIN_SECTION_RE.test(t)) { end = i; break; }
    const m = t.match(MD_HEAD_RE);
    if (m && (headLevel ? m[1].length <= headLevel : m[1].length <= 2)) { end = i; break; }
  }
  return { start, end };
}

export function missingHandoffGroups(sectionLines: string[]): string[] {
  const found = new Set<string>();
  for (const line of sectionLines) {
    const m = line.trim().match(GROUP_LINE_RE);
    const name = (m?.[1] || m?.[2] || '').toLowerCase();
    if (name) found.add(name);
  }
  return REQUIRED_HANDOFF_GROUPS.filter(g => !found.has(g.toLowerCase()));
}

function cleanLinkTarget(raw: string): string {
  const trimmed = raw.trim().split(/\s+/)[0] || '';
  if (!trimmed || trimmed.startsWith('#') || IGNORED_SCHEME_RE.test(trimmed)) return '';
  if (/<[^>]*>/.test(trimmed)) return '';
  return trimmed.split('#')[0];
}

function resolveFileUrl(target: string): string {
  try { return fileURLToPath(target); } catch { return decodeURIComponent(target.slice('file://'.length)); }
}

function expandHome(p: string): string {
  if (p === '~') return homeDir();
  if (p.startsWith('~/')) return join(homeDir(), p.slice(2));
  return p;
}

export function brokenHandoffLinks(
  sectionLines: string[],
  opts: { logFile: string; bankRoot: string; repoRoot?: string },
): string[] {
  const text = sectionLines.join('\n');
  const seen = new Set<string>();
  const broken: string[] = [];
  const check = (rawTarget: string) => {
    const cleaned = cleanLinkTarget(rawTarget);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    if (cleaned.startsWith('file://')) {
      if (!existsSync(resolveFileUrl(cleaned))) broken.push(cleaned);
      return;
    }
    const expanded = expandHome(cleaned);
    if (expanded.startsWith('/')) {
      if (!existsSync(expanded)) broken.push(cleaned);
      return;
    }
    const candidates = [
      resolve(dirname(opts.logFile), expanded),
      resolve(opts.bankRoot, expanded),
      resolve(opts.repoRoot || process.cwd(), expanded),
    ];
    if (!candidates.some(c => existsSync(c))) broken.push(cleaned);
  };
  for (const m of text.matchAll(MD_LINK_RE)) check(m[1]);
  for (const m of text.matchAll(FILE_URL_RE)) check(m[0]);
  return broken;
}

function formatCodeStateLines(state: CodeState): string[] {
  const uncommitted = state.uncommitted.length ? state.uncommitted.join(', ') : 'none';
  return [
    '- **Code state**',
    `  - branch: ${state.branch}`,
    `  - commit: ${state.commit}`,
    `  - worktree: ${state.worktree}`,
    `  - uncommitted: ${uncommitted}`,
    `  - unpushed: ${state.unpushed}`,
  ];
}

export function upsertCodeState(content: string, state: CodeState): string {
  const fmMatch = content.match(FM_RE);
  const head = fmMatch ? fmMatch[0] : '';
  const body = fmMatch ? content.slice(head.length) : content;
  const lines = body.split(/\r?\n/);
  const bounds = handoffBounds(lines);
  if (!bounds) throw new Error('missing Handoff: section');
  const block = formatCodeStateLines(state);
  let blockStart = -1;
  for (let i = bounds.start + 1; i < bounds.end; i++) {
    if (CODE_STATE_HEAD_RE.test(lines[i].trim())) { blockStart = i; break; }
  }
  if (blockStart >= 0) {
    let blockEnd = blockStart + 1;
    while (blockEnd < bounds.end && /^(?:  +|\t+)\S/.test(lines[blockEnd])) blockEnd++;
    lines.splice(blockStart, blockEnd - blockStart, ...block);
  } else {
    let insertAt = bounds.end;
    while (insertAt > bounds.start + 1 && !lines[insertAt - 1].trim()) insertAt--;
    lines.splice(insertAt, 0, ...block);
  }
  return `${head}${lines.join('\n').replace(/\n*$/, '\n')}`;
}
