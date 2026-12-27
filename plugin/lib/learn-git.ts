import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { git } from '../../bin/infra/git.ts';
import { BANK } from '../../bin/infra/roots.ts';
import { validateWriteTarget } from '../../bin/entity/learn-decisions.ts';
import { listProposalsByFile } from '../../bin/entity/learn-proposals.ts';
import type { LearnDiffLine, LearnFileHistoryEntry, LearnUnapprovedEdit } from '../protocol.ts';

const RECORD_SEP = '\x1e';
const LOG_FORMAT = `%x1e%H%x00%aI%x00%P%x00%s%x00%B%x00`;
const FILE_LIST_GLOBS = ['me.md', 'groups/*/guide.md', 'groups/*/howto/*.md'];
const SHA_RE = /^[0-9a-f]{40}$/i;
const TRAILER_RE = /^Bank-Learn:\s*(\d{4}-\d{2}-\d{2})#(\d+)\s*$/;
const NEWLY_LEARNED_HEADING = '## Newly learned';

interface RawCommit {
  sha: string;
  at: string;
  parents: string;
  subject: string;
  body: string;
  files: string[];
}

interface CommitEntry extends RawCommit {
  shortSha: string;
  lines: LearnDiffLine[];
}

interface TouchedEntry {
  sha: string;
  shortSha: string;
  at: string;
  targets: string[];
  root: boolean;
  learn: boolean;
}

interface AcceptedLine {
  sign: '+' | '-';
  norm: string;
  date: string;
}

const historyCache = new Map<string, CommitEntry[]>();
const touchedCache = new Map<string, TouchedEntry[]>();
const diffCache = new Map<string, LearnDiffLine[]>();

const normLine = (s: unknown): string => String(s ?? '').trim().replace(/^-\s+/, '').trim().toLowerCase().replace(/\s+/g, ' ');

function acceptedLinesFor(proposals: Array<Record<string, any>>, target: string): AcceptedLine[] {
  const accepted: AcceptedLine[] = [];
  for (const p of proposals ?? []) {
    if (p?.decision?.status !== 'accepted') continue;
    const decisionDate = typeof p?.decision?.at === 'string' && p.decision.at
      ? p.decision.at.slice(0, 10)
      : String(p?.day ?? '').slice(0, 10);
    const entries = Array.isArray(p.targets) ? p.targets : [];
    for (const entry of entries) {
      if (entry?.target && entry.target !== target) continue;
      const text = normLine(entry?.text);
      const before = normLine(entry?.before);
      const op = String(p.op ?? '').toLowerCase();
      const add = (sign: '+' | '-', norm: string) => {
        if (norm) accepted.push({ sign, norm, date: decisionDate });
      };
      if (op === 'delete') {
        add('-', text || before);
      } else if (op === 'edit' || op === 'replace') {
        add('+', text);
        add('-', before);
      } else {
        add('+', text);
      }
    }
  }
  return accepted;
}

function isIgnoredDiffLine(line: LearnDiffLine): boolean {
  const text = String(line?.text ?? '').trim();
  return !text || text === NEWLY_LEARNED_HEADING;
}

function lineApproved(line: LearnDiffLine, accepted: AcceptedLine[], commitDay: string): boolean {
  const norm = normLine(line.text);
  if (!norm) return false;
  return accepted.some(a => a.sign === line.sign && a.norm === norm && (!a.date || !commitDay || a.date <= commitDay));
}

function commitUnapproved(lines: LearnDiffLine[], accepted: AcceptedLine[], commitDay: string): boolean {
  return lines.some(line => !isIgnoredDiffLine(line) && !lineApproved(line, accepted, commitDay));
}

function hasLearnTrailer(body: string): boolean {
  return String(body ?? '').split(/\r?\n/).some(line => TRAILER_RE.test(line));
}

function parseDiffLines(raw: string): LearnDiffLine[] {
  if (!raw) return [];
  const lines: LearnDiffLine[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+') || line.startsWith('-')) {
      lines.push({ sign: line[0] as '+' | '-', text: line.slice(1) });
    }
  }
  return lines;
}

function countDiffLines(lines: LearnDiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.sign === '+') added += 1;
    else if (l.sign === '-') removed += 1;
  }
  return { added, removed };
}

function parseLogChunks(out: string): RawCommit[] {
  const commits: RawCommit[] = [];
  if (!out) return commits;
  for (const rawChunk of out.split(RECORD_SEP)) {
    const chunk = rawChunk.replace(/^\r?\n+/, '');
    if (!chunk.trim()) continue;
    const parts = chunk.split('\0');
    if (parts.length < 6) continue;
    const [sha = '', at = '', parents = '', subject = '', body = ''] = parts;
    if (!sha) continue;
    const rest = parts.slice(5).join('\0');
    const files = rest.split('\n').map(x => x.trim()).filter(Boolean);
    commits.push({ sha, at, parents, subject, body, files });
  }
  return commits;
}

function commitDiffLines(bank: string, head: string, sha: string, target: string): LearnDiffLine[] {
  const key = `${bank}\0${head}\0${sha}\0${target}`;
  const cached = diffCache.get(key);
  if (cached) return cached;
  const raw = git('show', '--format=', '-U0', sha, '--', target, { cwd: bank });
  const lines = parseDiffLines(raw);
  diffCache.set(key, lines);
  return lines;
}

function readTrimmed(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function readPackedRef(dir: string, ref: string): string {
  const packed = readTrimmed(join(dir, 'packed-refs'));
  if (!packed) return '';
  for (const line of packed.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
    const sp = trimmed.indexOf(' ');
    if (sp < 0) continue;
    if (trimmed.slice(sp + 1).trim() === ref) {
      const sha = trimmed.slice(0, sp).trim();
      if (SHA_RE.test(sha)) return sha;
    }
  }
  return '';
}

/**
 * Resolves git HEAD directly from `.git` files (HEAD, loose ref, packed-refs) without spawning git.
 * Handles both normal `.git` directories and worktree `.git` pointer files.
 */
export function gitHead(bank: string = BANK): string {
  try {
    const dotGit = join(bank, '.git');
    if (!existsSync(dotGit)) return '';
    const st = statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const content = readTrimmed(dotGit);
      if (!content.startsWith('gitdir:')) return '';
      const rawDir = content.slice('gitdir:'.length).trim();
      gitDir = isAbsolute(rawDir) ? rawDir : resolve(dirname(dotGit), rawDir);
    } else if (!st.isDirectory()) {
      return '';
    }
    const headRaw = readTrimmed(join(gitDir, 'HEAD'));
    if (!headRaw) return '';
    if (SHA_RE.test(headRaw)) return headRaw;
    if (!headRaw.startsWith('ref:')) return '';
    const ref = headRaw.slice('ref:'.length).trim();
    if (!ref || ref.includes('..')) return '';

    const commonRel = readTrimmed(join(gitDir, 'commondir'));
    const commonDir = commonRel ? resolve(gitDir, commonRel) : gitDir;

    for (const base of [gitDir, commonDir]) {
      const refSha = readTrimmed(join(base, ref));
      if (SHA_RE.test(refSha)) return refSha;
    }
    for (const base of [gitDir, commonDir]) {
      const packedSha = readPackedRef(base, ref);
      if (packedSha) return packedSha;
    }
    return '';
  } catch {
    return '';
  }
}

function buildHistoryEntry(c: CommitEntry, target: string, firstDay: string, accepted: AcceptedLine[]): LearnFileHistoryEntry {
  const commitDay = c.at.slice(0, 10);
  const root = !c.parents.trim();
  const learn = hasLearnTrailer(c.body);
  const beforeData = !firstDay || (Boolean(commitDay) && commitDay < firstDay);
  const { added, removed } = countDiffLines(c.lines);
  const base = { sha: c.sha, shortSha: c.shortSha, at: c.at, subject: c.subject, added, removed };
  const countsOnly = target === 'me.md' && beforeData;
  if (root) {
    return {
      ...base,
      ...(learn ? { learn: true as const } : {}),
      root: true,
      lines: [],
      ...(countsOnly ? { countsOnly: true as const } : {}),
      unapproved: false,
    };
  }
  if (learn) {
    return { ...base, learn: true, lines: c.lines, unapproved: false };
  }
  if (countsOnly) {
    return { ...base, lines: [], countsOnly: true, unapproved: false };
  }
  return {
    ...base,
    lines: c.lines,
    unapproved: !beforeData && commitUnapproved(c.lines, accepted, commitDay),
  };
}

/**
 * Git commit history page for a single learn write target, cached by (bank, HEAD, target, offset, limit).
 * Trailer commits are marked learn; root commits carry counts only and empty lines; me.md commits before
 * `firstDay` return counts only (zero text) and no commit before `firstDay` is marked unapproved.
 */
export function fileGitHistoryPage(
  target: string,
  { bank = BANK, proposals = [], limit = 20, offset = 0, firstDay = '' }: { bank?: string; proposals?: Array<Record<string, any>>; limit?: number; offset?: number; firstDay?: string } = {},
): { entries: LearnFileHistoryEntry[]; hasMore: boolean } {
  validateWriteTarget(target, bank);
  const head = gitHead(bank);
  if (!head) return { entries: [], hasMore: false };
  const rawLimit = Number(limit);
  const lim = Number.isFinite(rawLimit) && limit !== undefined && limit !== null ? Math.min(100, Math.max(1, Math.round(rawLimit))) : 20;
  const off = Math.max(0, Number(offset) || 0);
  const key = `${bank}\0${head}\0${target}\0${off}\0${lim}`;
  let commits = historyCache.get(key);
  if (!commits) {
    const out = git('log', '-n', String(off + lim + 1), `--format=${LOG_FORMAT}`, '--', target, { cwd: bank });
    commits = parseLogChunks(out).map(c => ({
      ...c,
      shortSha: c.sha.slice(0, 7),
      lines: commitDiffLines(bank, head, c.sha, target),
    }));
    historyCache.set(key, commits);
  }
  const accepted = acceptedLinesFor(proposals, target);
  const page = commits.slice(off, off + lim);
  return {
    entries: page.map(c => buildHistoryEntry(c, target, firstDay, accepted)),
    hasMore: commits.length > off + lim,
  };
}

export function fileGitHistory(
  target: string,
  opts: { bank?: string; proposals?: Array<Record<string, any>>; limit?: number; offset?: number; firstDay?: string } = {},
): LearnFileHistoryEntry[] {
  return fileGitHistoryPage(target, opts).entries;
}

/**
 * Detects commits touching learn write targets whose diff lines do not match accepted proposals.
 * Root and Bank-Learn trailer commits are skipped, as are commits before `firstDay` (or when `firstDay` is empty).
 * Raw git data is cached by (bank, HEAD).
 */
export function listUnapprovedFiles(
  { bank = BANK, proposalsByFile = null, limit = 30, firstDay = '' }: {
    bank?: string;
    proposalsByFile?: Map<string, Array<Record<string, any>>> | ((target: string) => Array<Record<string, any>>) | null;
    limit?: number;
    firstDay?: string;
  } = {},
): { head: string; files: Array<{ target: string; unapprovedCount: number; latestAt: string }>; byDay: Record<string, LearnUnapprovedEdit[]> } {
  const head = gitHead(bank);
  if (!head || !firstDay) return { head, files: [], byDay: {} };
  const lim = Math.max(1, Math.min(100, Number(limit) || 30));
  const cacheKey = `${bank}\0${head}\0${lim}`;
  let entries = touchedCache.get(cacheKey);
  if (!entries) {
    const out = git('log', '-n', String(lim), '--name-only', `--format=%x1e%H%x00%aI%x00%P%x00%s%x00%B%x00`, '--', ...FILE_LIST_GLOBS, { cwd: bank });
    entries = [];
    for (const commit of parseLogChunks(out)) {
      const targets: string[] = [];
      for (const file of commit.files) {
        try {
          validateWriteTarget(file, bank);
          if (!targets.includes(file)) targets.push(file);
        } catch {
        }
      }
      if (!targets.length) continue;
      entries.push({
        sha: commit.sha,
        shortSha: commit.sha.slice(0, 7),
        at: commit.at,
        targets,
        root: !commit.parents.trim(),
        learn: hasLearnTrailer(commit.body),
      });
    }
    touchedCache.set(cacheKey, entries);
  }

  const acceptedByTarget = new Map<string, AcceptedLine[]>();
  const getAccepted = (target: string): AcceptedLine[] => {
    let list = acceptedByTarget.get(target);
    if (list) return list;
    let proposals: Array<Record<string, any>> = [];
    if (typeof proposalsByFile === 'function') {
      proposals = proposalsByFile(target) ?? [];
    } else if (proposalsByFile instanceof Map) {
      proposals = proposalsByFile.get(target) ?? [];
    } else {
      try { proposals = listProposalsByFile(target, { bank }); } catch { proposals = []; }
    }
    list = acceptedLinesFor(proposals, target);
    acceptedByTarget.set(target, list);
    return list;
  };

  const fileStats = new Map<string, { target: string; unapprovedCount: number; latestAt: string }>();
  const byDay: Record<string, LearnUnapprovedEdit[]> = {};

  for (const entry of entries) {
    if (entry.root || entry.learn) continue;
    const day = entry.at.slice(0, 10);
    if (!day || day < firstDay) continue;
    for (const target of entry.targets) {
      const lines = commitDiffLines(bank, head, entry.sha, target);
      if (lines.length === 0) continue;
      const accepted = getAccepted(target);
      if (!commitUnapproved(lines, accepted, day)) continue;
      const prev = fileStats.get(target);
      if (!prev) {
        fileStats.set(target, { target, unapprovedCount: 1, latestAt: entry.at });
      } else {
        prev.unapprovedCount += 1;
        if (entry.at > prev.latestAt) prev.latestAt = entry.at;
      }
      if (!byDay[day]) byDay[day] = [];
      byDay[day].push({ target, sha: entry.sha, shortSha: entry.shortSha, at: entry.at, lines });
    }
  }

  const files = [...fileStats.values()].sort((a, b) => {
    if (a.target === 'me.md') return 1;
    if (b.target === 'me.md') return -1;
    return a.target.localeCompare(b.target);
  });

  return { head, files, byDay };
}

export function resetLearnGitCache(): void {
  historyCache.clear();
  touchedCache.clear();
  diffCache.clear();
}
