import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { git } from '../../bin/infra/git.ts';
import { BANK } from '../../bin/infra/roots.ts';
import { validateWriteTarget } from '../../bin/entity/learn-decisions.ts';
import { listProposalsByFile } from '../../bin/entity/learn-proposals.ts';
import type { LearnDiffLine, LearnFileHistoryEntry, LearnUnapprovedEdit } from '../protocol.ts';

const COMMIT_MARKER = '__COMMIT__';
const FILE_LIST_GLOBS = ['me.md', 'groups/*/guide.md', 'groups/*/howto/*.md'];
const SHA_RE = /^[0-9a-f]{40}$/i;

interface CommitEntry {
  sha: string;
  shortSha: string;
  at: string;
  subject: string;
  lines: LearnDiffLine[];
}

interface TouchedEntry {
  sha: string;
  shortSha: string;
  at: string;
  targets: string[];
}

const historyCache = new Map<string, CommitEntry[]>();
const touchedCache = new Map<string, TouchedEntry[]>();
const diffCache = new Map<string, LearnDiffLine[]>();

const normLine = (s: unknown): string => String(s ?? '').trim().replace(/^-\s+/, '').trim().toLowerCase().replace(/\s+/g, ' ');

function acceptedLinesFor(proposals: Array<Record<string, any>>, target: string): Set<string> {
  const accepted = new Set<string>();
  for (const p of proposals ?? []) {
    if (p?.decision?.status !== 'accepted') continue;
    const entries = Array.isArray(p.targets) ? p.targets : [];
    for (const entry of entries) {
      if (entry?.target && entry.target !== target) continue;
      const t = normLine(entry?.text);
      const b = normLine(entry?.before);
      if (t) accepted.add(t);
      if (b) accepted.add(b);
    }
  }
  return accepted;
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

/**
 * Git commit history for a single learn write target, cached by (bank, HEAD).
 * For `me.md`, only `+`/`-` diff lines are returned; for commits before `firstDay` (or when no proposals exist yet),
 * `me.md` returns counts only (zero text) and no file's commits are marked unapproved.
 */
export function fileGitHistory(
  target: string,
  { bank = BANK, proposals = [], limit = 20, firstDay = '' }: { bank?: string; proposals?: Array<Record<string, any>>; limit?: number; firstDay?: string } = {},
): LearnFileHistoryEntry[] {
  validateWriteTarget(target, bank);
  const head = gitHead(bank);
  if (!head) return [];
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const key = `${bank}\0${head}\0${target}\0${lim}`;
  let commits = historyCache.get(key);
  if (!commits) {
    const out = git('log', '--format=%H%x00%aI%x00%s', '-n', String(lim), '--', target, { cwd: bank });
    commits = [];
    if (out) {
      for (const row of out.split('\n')) {
        if (!row) continue;
        const [sha = '', at = '', ...rest] = row.split('\0');
        if (!sha) continue;
        const subject = rest.join('\0');
        const lines = commitDiffLines(bank, head, sha, target);
        commits.push({ sha, shortSha: sha.slice(0, 7), at, subject, lines });
      }
    }
    historyCache.set(key, commits);
  }
  const accepted = acceptedLinesFor(proposals, target);
  return commits.map(c => {
    const commitDay = c.at.slice(0, 10);
    const beforeData = !firstDay || (Boolean(commitDay) && commitDay < firstDay);
    if (target === 'me.md' && beforeData) {
      const { added, removed } = countDiffLines(c.lines);
      return {
        sha: c.sha,
        shortSha: c.shortSha,
        at: c.at,
        subject: c.subject,
        lines: [],
        added,
        removed,
        countsOnly: true,
        unapproved: false,
      };
    }
    return {
      sha: c.sha,
      shortSha: c.shortSha,
      at: c.at,
      subject: c.subject,
      lines: c.lines,
      unapproved: !beforeData && c.lines.length > 0 && c.lines.some(l => !accepted.has(normLine(l.text))),
    };
  });
}

/**
 * Detects commits touching learn write targets whose diff lines do not match accepted proposals.
 * Commits before `firstDay` (or when `firstDay` is empty) are never marked unapproved.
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
    const out = git('log', '-n', String(lim), '--name-only', `--format=${COMMIT_MARKER}%H%x00%aI`, '--', ...FILE_LIST_GLOBS, { cwd: bank });
    entries = [];
    if (out) {
      let cur: TouchedEntry | null = null;
      for (const rawLine of out.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith(COMMIT_MARKER)) {
          const [sha = '', at = ''] = line.slice(COMMIT_MARKER.length).split('\0');
          cur = sha ? { sha, shortSha: sha.slice(0, 7), at, targets: [] } : null;
          if (cur) entries.push(cur);
        } else if (cur) {
          try {
            validateWriteTarget(line, bank);
            if (!cur.targets.includes(line)) cur.targets.push(line);
          } catch {
          }
        }
      }
    }
    touchedCache.set(cacheKey, entries);
  }

  const acceptedByTarget = new Map<string, Set<string>>();
  const getAccepted = (target: string): Set<string> => {
    let set = acceptedByTarget.get(target);
    if (set) return set;
    let proposals: Array<Record<string, any>> = [];
    if (typeof proposalsByFile === 'function') {
      proposals = proposalsByFile(target) ?? [];
    } else if (proposalsByFile instanceof Map) {
      proposals = proposalsByFile.get(target) ?? [];
    } else {
      try { proposals = listProposalsByFile(target, { bank }); } catch { proposals = []; }
    }
    set = acceptedLinesFor(proposals, target);
    acceptedByTarget.set(target, set);
    return set;
  };

  const fileStats = new Map<string, { target: string; unapprovedCount: number; latestAt: string }>();
  const byDay: Record<string, LearnUnapprovedEdit[]> = {};

  for (const entry of entries) {
    const day = entry.at.slice(0, 10);
    if (!day || day < firstDay) continue;
    for (const target of entry.targets) {
      const lines = commitDiffLines(bank, head, entry.sha, target);
      if (lines.length === 0) continue;
      const accepted = getAccepted(target);
      const unapproved = lines.some(l => !accepted.has(normLine(l.text)));
      if (!unapproved) continue;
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
