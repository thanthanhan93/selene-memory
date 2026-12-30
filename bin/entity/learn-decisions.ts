// Learn decisions entity: the one owner of proposal write targets, guards and decision batches.
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { BANK } from '../infra/roots.ts';
import { secretHits } from '../infra/secrets.ts';
import { DATE_RE } from '../infra/time.ts';
import {
  acquireBankSyncLock,
  bankRelativePaths,
  clearStaleIndexLock,
  commitPaths,
  isBankGitRepo,
  lastCommitChange,
  releaseBankSyncLock,
  resetPathsToHead,
  stagedOnlyContent,
  uncommittedPaths,
} from './bank-git.ts';
import { casesPath, readCases, withGroupWriteLock } from './group-memory.ts';
import {
  PROPOSAL_STATUSES,
  isMeOnly,
  proposalDayPath,
  readDayFile,
  readLearnIndex,
  updateIndexForDay,
  withProposalsLock,
  writeDayFile,
} from './learn-proposals.ts';
import {
  appendLine,
  appendMeLine,
  findLineIndex,
  hasLine,
  headingAbove,
  isRewordedLine,
  removeMeLine,
  sectionEnd,
  stripDash,
} from './rule-text.ts';

const SAFE_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SAFE_MD_RE = /^[a-z0-9][a-z0-9._-]*\.md$/;
const GUIDE_RE = /^groups\/([^/]+)\/guide\.md$/;
const HOWTO_RE = /^groups\/([^/]+)\/howto\/([^/]+)$/;
const ME_LOCK_NAME = '__me__';

type EditRecord = {
  written: boolean;
  index?: number;
  line?: string;
  prevLine?: string | null;
  nextLine?: string | null;
  heading?: string | null;
  priorCount?: number;
  eol?: string;
  trailingNewline?: boolean;
};
type TargetWrite = { path: string; content: string };
type TargetPlan = { writes: TargetWrite[]; record: EditRecord[] | null };
type ValidatedEdit = { entry: Record<string, any>; info: { target: string; fullPath: string; kind: string } };

const normText = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);

function parseWriteTarget(target: string): { kind: 'me' | 'guide' | 'howto'; group: string | null; parents: string[] } {
  if (typeof target !== 'string' || !target) {
    throw new Error('invalid write target: must be a non-empty string');
  }
  if (target.includes('\0') || target.includes('\\') || target.split('/').includes('..')) {
    throw new Error(`invalid write target: ${target}`);
  }
  if (target === 'me.md') {
    return { kind: 'me', group: null, parents: [] };
  }
  const guideMatch = GUIDE_RE.exec(target);
  if (guideMatch) {
    const group = guideMatch[1];
    if (!SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid write target: ${target}`);
    }
    return {
      kind: 'guide',
      group,
      parents: ['groups', `groups/${group}`],
    };
  }
  const howtoMatch = HOWTO_RE.exec(target);
  if (howtoMatch) {
    const [, group, file] = howtoMatch;
    if (!SAFE_NAME_RE.test(group) || group === 'learn' || !SAFE_MD_RE.test(file)) {
      throw new Error(`invalid write target: ${target}`);
    }
    return {
      kind: 'howto',
      group,
      parents: ['groups', `groups/${group}`, `groups/${group}/howto`],
    };
  }
  throw new Error(`invalid write target: ${target}`);
}

export function validateWriteTarget(target: string, bank: string = BANK) {
  const parsed = parseWriteTarget(target);
  let bankRoot: string;
  try {
    bankRoot = realpathSync(bank);
  } catch (e) {
    throw new Error(`bank root unavailable: ${(e as Error).message}`);
  }
  const groupsRootReal = join(bankRoot, 'groups');
  for (let i = 0; i < parsed.parents.length; i++) {
    const rel = parsed.parents[i];
    const dir = join(bankRoot, rel);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) continue;
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      throw new Error(`refusing unsafe directory target: ${target}`);
    }
    const allowedRoot = i === 0 ? bankRoot : groupsRootReal;
    if (st.isSymbolicLink() && !under(real, allowedRoot)) {
      throw new Error(`refusing symlink parent escaping bank root: ${rel}`);
    }
    if (!under(real, allowedRoot)) {
      throw new Error(`refusing parent path escaping bank root: ${rel}`);
    }
    if (!st.isDirectory() && !(st.isSymbolicLink() && lstatSync(real).isDirectory())) {
      throw new Error(`refusing non-directory parent path: ${rel}`);
    }
  }
  const fullPath = join(bankRoot, target);
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`refusing symlink target: ${target}`);
    }
    if (!st.isFile()) {
      throw new Error(`refusing non-regular file target: ${target}`);
    }
    let real;
    try {
      real = realpathSync(fullPath);
    } catch {
      throw new Error(`refusing unreadable target: ${target}`);
    }
    if (!real.startsWith(bankRoot + sep)) {
      throw new Error(`refusing target escaping bank root: ${target}`);
    }
  }
  return { target, fullPath, kind: parsed.kind, group: parsed.group };
}

function assertNoSecrets(text: string, label: string) {
  const hits = secretHits(String(text ?? ''));
  if (hits.length > 0) {
    const names = [...new Set(hits.map(h => h.name))];
    throw new Error(`refusing secret pattern in ${label}: ${names.join(', ')}`);
  }
}

function splitLines(content: string) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return { lines, eol, hasTrailingNewline };
}

function joinLines(lines: string[], eol: string, hasTrailingNewline: boolean) {
  if (lines.length === 0) return '';
  return lines.join(eol) + (hasTrailingNewline ? eol : '');
}

const stripTrailingNewlines = (s: unknown) => String(s ?? '').replace(/\r?\n+$/, '');
const entryText = (entry: Record<string, any>) => stripTrailingNewlines(entry.text);
const entryBefore = (entry: Record<string, any>) => stripTrailingNewlines(entry.before);
const deleteLineText = (entry: Record<string, any>) => stripTrailingNewlines(entry.text || entry.before || '');
const matchNeedle = (s: unknown) => stripTrailingNewlines(s).trim();

function matchLineIndex(lines: string[], needle: string) {
  const exact = matchNeedle(needle);
  if (!exact) return -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === exact) return i;
  }
  return findLineIndex(lines, exact);
}

const foldLine = (s: unknown) => matchNeedle(s).replace(/\s+/g, ' ').toLowerCase();

const lineMatchesNeedle = (line: string, needle: string) => {
  const exact = matchNeedle(needle);
  if (!exact) return !line.trim();
  return line.trim() === exact || stripDash(line) === stripDash(exact);
};

const countMatchingLines = (lines: string[], needle: string) => lines.filter(l => lineMatchesNeedle(l, needle)).length;

const nearestLineIndex = (lines: string[], needle: string, desired: number, from = 0, to = lines.length) => {
  let best = -1;
  let bestDist = Infinity;
  for (let i = from; i < to; i++) {
    if (!lineMatchesNeedle(lines[i], needle)) continue;
    const dist = Math.abs(i - desired);
    if (dist < bestDist) {
      best = i;
      bestDist = dist;
    }
  }
  return best;
};

function editKey(op: unknown, entry: Record<string, any>, foldCase: boolean) {
  const target = String(entry.target ?? '');
  if (op === 'add') {
    const line = stripDash(entryText(entry));
    return `add\0${target}\0${foldCase ? line.replace(/\s+/g, ' ').toLowerCase() : line}`;
  }
  if (op === 'edit') {
    const before = matchNeedle(entryBefore(entry));
    const after = entryText(entry);
    return `edit\0${target}\0${foldCase ? foldLine(stripDash(before)) : before}\0${foldCase ? foldLine(stripDash(after)) : after}`;
  }
  if (op === 'delete') {
    const line = matchNeedle(deleteLineText(entry));
    return `delete\0${target}\0${foldCase ? foldLine(stripDash(line)) : line}`;
  }
  return JSON.stringify([op, target, entryText(entry), entryBefore(entry)]);
}

function groupByKey(op: unknown, entries: Array<Record<string, any>>, foldCase: boolean) {
  const byKey = new Map<string, Array<Record<string, any>>>();
  for (const entry of entries) {
    const key = editKey(op, entry, foldCase);
    const group = byKey.get(key);
    if (group) group.push(entry);
    else byKey.set(key, [entry]);
  }
  return [...byKey.values()];
}

function entriesLike(op: unknown, chosen: Record<string, any>, variants: Array<Record<string, any>>, meOnly: boolean) {
  if (op === 'add' || meOnly) return [chosen];
  const exact = editKey(op, chosen, false);
  return variants.filter(entry => editKey(op, entry, false) === exact);
}

type ProposalEditPlan = 'deduped' | 'base' | 'legacy';

function recordedWriter(proposal: Record<string, any>): ProposalEditPlan {
  if (proposal.writtenCaseFold === true) return 'deduped';
  if (proposal.writtenDeduped === true) return 'base';
  return 'legacy';
}

function splitEditByMatchedLine(variants: Array<Record<string, any>>, lines: string[] | null) {
  if (!lines || variants.length < 2) return [variants];
  const matched = variants.map(entry => ({ entry, idx: matchLineIndex(lines, entryBefore(entry)) }));
  const lineIndices = new Set(matched.filter(m => m.idx !== -1).map(m => m.idx));
  if (lineIndices.size <= 1) return [variants];
  const byLine = new Map<number, Array<Record<string, any>>>();
  for (const { entry, idx } of matched) {
    if (idx === -1) continue;
    const bucket = byLine.get(idx);
    if (bucket) bucket.push(entry);
    else byLine.set(idx, [entry]);
  }
  return [...byLine.values()];
}

function readTargetLines(entry: Record<string, any>, bank: string | undefined, cache: Map<string, string[] | null>) {
  if (!bank) return null;
  const target = String(entry.target ?? '');
  if (cache.has(target)) return cache.get(target)!;
  let lines: string[] | null = null;
  try {
    const info = checkEntry(entry, bank);
    if (existsSync(info.fullPath)) lines = splitLines(readFileSync(info.fullPath, 'utf8')).lines;
  } catch {
    lines = null;
  }
  cache.set(target, lines);
  return lines;
}

function plannedEdits(proposal: Record<string, any>, writer: ProposalEditPlan, bank?: string): Array<Record<string, any>> {
  const op = proposal?.op;
  const targets: unknown[] = Array.isArray(proposal?.targets) ? proposal.targets : [];
  const entries = targets.filter((e): e is Record<string, any> => Boolean(e) && typeof e === 'object' && !Array.isArray(e));
  const meOnly = isMeOnly(proposal);
  if (writer === 'deduped') {
    const groups = groupByKey(op, entries, true);
    const cache = new Map<string, string[] | null>();
    const split = op === 'edit' && bank
      ? groups.flatMap(variants => splitEditByMatchedLine(variants, readTargetLines(variants[0], bank, cache)))
      : groups;
    return split.flatMap(variants => entriesLike(op, variants[0], variants, meOnly));
  }
  const everyEntryWritten = (writer === 'legacy' && op === 'edit') || (op !== 'add' && !meOnly);
  if (everyEntryWritten) return entries;
  return groupByKey(op, entries, writer === 'base' && op === 'add' && meOnly).map(([first]) => first);
}

const isEntryRecord = (entry: unknown) => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, any>).written !== 'boolean';

const acceptedEdits = (proposal: Record<string, any>): Array<Record<string, any>> => {
  if (Array.isArray(proposal.writtenEntries)) return proposal.writtenEntries;
  if (Array.isArray(proposal.writtenEdits) && proposal.writtenEdits.length > 0 && proposal.writtenEdits.every(isEntryRecord)) {
    return proposal.writtenEdits;
  }
  return plannedEdits(proposal, recordedWriter(proposal));
};

/** Edits the card shows: what an accepted proposal wrote, or what accepting it would write. */
export function proposalEdits(proposal: Record<string, any>, bank?: string): Array<Record<string, any>> {
  return proposal?.decision?.status === 'accepted' ? acceptedEdits(proposal) : plannedEdits(proposal, 'deduped', bank);
}

function pickVariant(op: string, variants: Array<Record<string, any>>, content: string): Record<string, any> {
  const [first] = variants;
  if (op === 'add') return first;
  const { lines } = splitLines(content);
  const has = (text: string) => matchLineIndex(lines, text) !== -1;
  if (op === 'delete') return variants.find(entry => has(deleteLineText(entry))) ?? first;
  return variants.find(entry => has(entryBefore(entry))) ?? variants.find(entry => has(entryText(entry))) ?? first;
}

type OpResult = {
  content: string;
  changed: boolean;
  alreadyApplied: boolean;
  index?: number;
  line?: string;
  prevLine?: string | null;
  nextLine?: string | null;
  heading?: string | null;
  priorCount?: number;
  eol?: string;
  trailingNewline?: boolean;
};

function applyOp(op: string, entry: Record<string, any>, content: string, info: { target: string; kind: string }): OpResult {
  if (op === 'add') {
    const raw = entryText(entry);
    if (!stripDash(raw)) throw new Error(`${info.target}: empty proposal text`);
    if (info.kind === 'me') return appendMeLine(content, raw);
    if (hasLine(content, raw)) return { content, changed: false, alreadyApplied: true };
    return { content: appendLine(content, raw), changed: true, alreadyApplied: false };
  }
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'edit') {
    const before = entryBefore(entry);
    const after = entryText(entry);
    const idx = matchLineIndex(lines, before);
    if (idx === -1) {
      if (matchLineIndex(lines, after) !== -1) return { content, changed: false, alreadyApplied: true };
      throw new Error(`${info.target}: target file changed since run (line not found)`);
    }
    if (before === after || lines[idx] === after) return { content, changed: false, alreadyApplied: true };
    const line = lines[idx];
    lines[idx] = after;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true, alreadyApplied: false, line, index: idx };
  }
  if (op === 'delete') {
    const lineText = deleteLineText(entry);
    const idx = matchLineIndex(lines, lineText);
    if (idx === -1) {
      if (lines.some(l => isRewordedLine(l, lineText))) {
        throw new Error(`${info.target}: target file changed since run (line not found)`);
      }
      return { content, changed: false, alreadyApplied: true };
    }
    const deleted = lines[idx];
    const prevLine = idx > 0 ? lines[idx - 1] : null;
    const nextLine = idx < lines.length - 1 ? lines[idx + 1] : null;
    const heading = headingAbove(lines, idx);
    const priorCount = countMatchingLines(lines, lineText);
    lines.splice(idx, 1);
    return {
      content: joinLines(lines, eol, hasTrailingNewline),
      changed: true,
      alreadyApplied: false,
      index: idx,
      line: deleted,
      prevLine,
      nextLine,
      heading,
      priorCount,
      eol,
      trailingNewline: hasTrailingNewline,
    };
  }
  throw new Error(`invalid proposal op: ${String(op)}`);
}

function revertOp(op: string, entry: Record<string, any>, content: string, info: { target: string; kind: string }): { content: string; changed: boolean } {
  if (op === 'add') {
    const lineText = entryText(entry);
    if (info.kind === 'me') {
      const res = removeMeLine(content, lineText);
      if (!res.found) return { content, changed: false };
      return { content: res.content, changed: res.changed };
    }
    const { lines, eol, hasTrailingNewline } = splitLines(content);
    const idx = matchLineIndex(lines, lineText);
    if (idx === -1) return { content, changed: false };
    lines.splice(idx, 1);
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'edit') {
    const before = entryBefore(entry);
    const after = entryText(entry);
    const idx = matchLineIndex(lines, after);
    if (idx === -1) return { content, changed: false };
    lines[idx] = before;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  if (op === 'delete') {
    const lineText = deleteLineText(entry);
    if (info.kind === 'me') return appendMeLine(content, lineText);
    if (hasLine(content, lineText)) return { content, changed: false };
    return { content: appendLine(content, lineText), changed: true };
  }
  throw new Error(`invalid proposal op: ${String(op)}`);
}

function replaceFilesTogether(writes: { path: string; content: string }[]) {
  if (writes.length === 0) return;
  const files = writes.map(w => {
    const st = lstatSync(w.path, { throwIfNoEntry: false });
    return {
      ...w,
      tmp: `${w.path}.tmp-${process.pid}-${randomUUID()}`,
      original: st ? { bytes: readFileSync(w.path), mode: st.mode & 0o7777 } : null,
    };
  });
  const replaced: typeof files = [];
  try {
    for (const f of files) {
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.tmp, f.content, f.original ? { mode: f.original.mode } : undefined);
      if (f.original) chmodSync(f.tmp, f.original.mode);
    }
    for (const f of files) {
      renameSync(f.tmp, f.path);
      replaced.push(f);
    }
  } catch (e) {
    const unrestored: string[] = [];
    for (const f of replaced) {
      try {
        if (f.original === null) {
          rmSync(f.path);
        } else {
          chmodSync(f.path, f.original.mode | 0o200);
          writeFileSync(f.path, f.original.bytes);
          chmodSync(f.path, f.original.mode);
        }
      } catch {
        unrestored.push(f.path);
      }
    }
    for (const f of files) {
      try { rmSync(f.tmp, { force: true }); } catch {}
    }
    if (unrestored.length) {
      throw new Error(`${(e as Error).message}; could not restore ${unrestored.join(', ')}`, { cause: e });
    }
    throw e;
  }
}

function snapshotFiles(paths: string[]) {
  return paths.map(path => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return { path, original: st ? { bytes: readFileSync(path), mode: st.mode & 0o7777 } : null };
  });
}

function restoreFiles(snaps: ReturnType<typeof snapshotFiles>) {
  const unrestored: string[] = [];
  for (const f of snaps) {
    try {
      if (f.original === null) {
        rmSync(f.path, { force: true });
      } else {
        chmodSync(f.path, f.original.mode | 0o200);
        writeFileSync(f.path, f.original.bytes);
        chmodSync(f.path, f.original.mode);
      }
    } catch {
      unrestored.push(f.path);
    }
  }
  if (unrestored.length) throw new Error(`could not restore ${unrestored.join(', ')}`);
}

function dirtyTargetContent(bank: string, rel: string): string {
  const staged = stagedOnlyContent(bank, rel);
  if (staged !== undefined) return staged;
  const full = join(bank, rel);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
}

function assertTargetsSecretFree(bank: string, dirty: string[]) {
  for (const rel of dirty) assertNoSecrets(dirtyTargetContent(bank, rel), rel);
}

const learnTrailer = (day: string, number: number) => `Bank-Learn: ${day}#${number}`;

function writeAndCommitDecision(day: string, proposal: Record<string, any>, bank: string, planWrites: (() => TargetPlan) | null, caseWrites: TargetWrite[]): EditRecord[] | null {
  if (planWrites === null) {
    replaceFilesTogether(caseWrites);
    return null;
  }
  const token = acquireBankSyncLock(bank);
  if (token === null) throw new Error('bank sync lock: another writer is running');
  try {
    const { writes, record } = planWrites();
    const allWrites = [...writes, ...caseWrites];
    if (writes.length === 0) {
      replaceFilesTogether(allWrites);
      return record;
    }
    const touched = bankRelativePaths(bank, writes.map(w => w.path));
    writes.forEach((w, i) => assertNoSecrets(w.content, touched[i]));
    if (!isBankGitRepo(bank)) {
      replaceFilesTogether(allWrites);
      return record;
    }
    clearStaleIndexLock(bank);
    const dirty = uncommittedPaths(bank, touched);
    if (dirty.length) {
      assertTargetsSecretFree(bank, dirty);
      commitPaths(bank, dirty, `bank: manual changes to ${dirty.join(', ')}`);
    }
    const snap = snapshotFiles(allWrites.map(w => w.path));
    try {
      replaceFilesTogether(allWrites);
      commitPaths(bank, touched, `bank: learn decision ${day}#${proposal.number}\n\n${learnTrailer(day, proposal.number)}`);
    } catch (e) {
      try { restoreFiles(snap); } catch {}
      resetPathsToHead(bank, touched);
      throw e;
    }
    return record;
  } finally {
    releaseBankSyncLock(bank, token);
  }
}

function buildCasesContent(cases: Array<Record<string, any>>) {
  return cases.map(c => JSON.stringify(c) + '\n').join('');
}

function planCasesWrites(proposal: Record<string, any>, action: 'add' | 'remove', at: string, bank: string) {
  if (proposal.op === 'delete') return [];
  const casesByGroup = new Map<string, Array<Record<string, any>>>();
  const dirtyGroups = new Set<string>();

  for (const entry of proposal.targets ?? []) {
    const group = entry?.group;
    if (typeof group !== 'string' || !SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid target group: ${String(group)}`);
    }
    let cases = casesByGroup.get(group);
    if (!cases) {
      cases = [...readCases(group, bank)];
      casesByGroup.set(group, cases);
    }
    const text = String(entry.text || entry.before || '').trim();
    const lesson = stripDash(text);
    const keyText = normText(text);
    const keyLesson = normText(lesson);
    const matches = (c: Record<string, any>) => Boolean(
      c && c.status === 'dropped' && (
        (keyText !== '' && normText(c.text) === keyText) ||
        (keyLesson !== '' && normText(c.lesson) === keyLesson)
      )
    );
    if (action === 'add') {
      if (!cases.some(matches)) {
        cases.push({ at, text, lesson, count: 1, status: 'dropped', droppedAt: at });
        dirtyGroups.add(group);
      }
    } else {
      const kept = cases.filter(c => !matches(c));
      if (kept.length !== cases.length) {
        casesByGroup.set(group, kept);
        dirtyGroups.add(group);
      }
    }
  }

  return [...dirtyGroups].map(group => ({
    path: casesPath(group, bank),
    content: buildCasesContent(casesByGroup.get(group) ?? []),
  }));
}

function linesWrittenByAccept(bank: string, fullPath: string, line: string, trailer: string): number {
  const change = lastCommitChange(bank, bankRelativePaths(bank, [fullPath])[0], `^${trailer}$`);
  if (!change) return Infinity;
  const count = (content: string) => splitLines(content).lines.filter(l => l.trim() === line).length;
  const written = count(change.after) - count(change.before);
  return written > 0 ? written : Infinity;
}

const cannotRevert = (target: string) => new Error(`${target}: target file changed there; cannot revert`);

interface TargetInfo { target: string; fullPath: string; kind: string }

function checkEntry(entry: Record<string, any>, bank: string): TargetInfo {
  const info = validateWriteTarget(entry?.target, bank);
  assertNoSecrets(entry?.text ?? '', `${entry.target} (text)`);
  assertNoSecrets(entry?.before ?? '', `${entry.target} (before)`);
  return info;
}

function assertTargetList(proposal: Record<string, any>) {
  const rawTargets = proposal?.targets ?? [];
  if (!Array.isArray(rawTargets) || rawTargets.some((entry: unknown) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
    throw new Error('invalid proposal target');
  }
}

function openTargets(infos: TargetInfo[], bank: string) {
  const initial = new Map<string, string>();
  const repo = isBankGitRepo(bank);
  for (const { fullPath } of infos) {
    if (initial.has(fullPath)) continue;
    const staged = repo ? stagedOnlyContent(bank, bankRelativePaths(bank, [fullPath])[0]) : undefined;
    initial.set(fullPath, staged !== undefined ? staged : existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : '');
  }
  const working = new Map(initial);
  return {
    read: (path: string) => working.get(path) ?? '',
    write: (path: string, content: string) => { working.set(path, content); },
    writes: () => [...working]
      .filter(([path, content]) => content !== initial.get(path))
      .map(([path, content]) => ({ path, content })),
  };
}

function clampedIndex(index: unknown, length: number) {
  return typeof index === 'number' && Number.isFinite(index)
    ? Math.max(0, Math.min(Math.trunc(index), length))
    : length;
}

type Section = { heading: number; end: number };

function recordedSections(lines: string[], heading: string | null): Section[] {
  const headings = heading === null ? [-1] : lines.flatMap((l, i) => lineMatchesNeedle(l, heading) ? [i] : []);
  return headings.map(i => ({ heading: i, end: sectionEnd(lines, i) }));
}

function anchoredPoint(lines: string[], rec: EditRecord, recorded: number, sections: Section[]): number | null {
  const anchors = [
    { line: rec.prevLine, offset: 1, range: (s: Section): [number, number] => [Math.max(s.heading, 0), s.end] },
    { line: rec.nextLine, offset: 0, range: (s: Section): [number, number] => [s.heading + 1, Math.min(s.end + 1, lines.length)] },
  ];
  for (const blank of [false, true]) {
    for (const { line, offset, range } of anchors) {
      if (typeof line !== 'string' || !line.trim() !== blank) continue;
      const desired = recorded - offset;
      const found = sections.map(s => nearestLineIndex(lines, line, desired, ...range(s))).filter(i => i >= 0);
      if (found.length) return found.sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0] + offset;
    }
  }
  return null;
}

function insertionPoint(lines: string[], rec: EditRecord, recorded: number): number | null {
  const hasAnchors = rec.prevLine !== undefined || rec.nextLine !== undefined;
  if (!hasAnchors) return clampedIndex(rec.index, lines.length);
  const heading = rec.heading ?? null;
  const sections = recordedSections(lines, heading);
  const anchored = anchoredPoint(lines, rec, recorded, sections);
  if (anchored !== null) return anchored;
  if (rec.prevLine === null && rec.nextLine === null) return clampedIndex(rec.index, lines.length);
  const section = sections.sort((a, b) => Math.abs(a.heading - recorded) - Math.abs(b.heading - recorded))[0];
  if (!section || recorded < lines.length) return null;
  if (heading === null && section.end < lines.length) return null;
  return section.end;
}

function restoreDeletedLine(content: string, rec: EditRecord, fallbackLine: string, target: string) {
  const line = typeof rec.line === 'string' ? rec.line : fallbackLine;
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (typeof rec.priorCount === 'number' && countMatchingLines(lines, line) >= rec.priorCount) return null;
  const recorded = typeof rec.index === 'number' && Number.isFinite(rec.index) ? Math.trunc(rec.index) : lines.length;
  const at = insertionPoint(lines, rec, recorded);
  if (at === null) throw cannotRevert(target);
  const nextEol = content === '' && typeof rec.eol === 'string' ? rec.eol : eol;
  const nextTrailing = content === '' && typeof rec.trailingNewline === 'boolean' ? rec.trailingNewline : hasTrailingNewline;
  lines.splice(at, 0, line);
  return joinLines(lines, nextEol, nextTrailing);
}

function recordedEdits(proposal: Record<string, any>, count: number): EditRecord[] | null {
  const record = proposal.writtenEdits;
  if (!Array.isArray(record) || record.length !== count) return null;
  if (!record.every(r => Boolean(r) && typeof r === 'object' && typeof (r as EditRecord).written === 'boolean')) return null;
  return record as EditRecord[];
}

function revertRecordedTargets(op: string, validated: ValidatedEdit[], record: EditRecord[], files: ReturnType<typeof openTargets>) {
  if (op === 'delete') {
    for (let i = validated.length - 1; i >= 0; i--) {
      const rec = record[i];
      if (!rec?.written) continue;
      const { entry, info } = validated[i];
      const next = restoreDeletedLine(files.read(info.fullPath), rec, deleteLineText(entry), info.target);
      if (next === null) continue;
      files.write(info.fullPath, next);
    }
    return;
  }
  for (let i = 0; i < validated.length; i++) {
    const rec = record[i];
    if (!rec?.written) continue;
    const { entry, info } = validated[i];
    const res = revertOp(op, entry, files.read(info.fullPath), info);
    if (!res.changed) throw cannotRevert(info.target);
    files.write(info.fullPath, res.content);
  }
}

function revertLegacyTargets(day: string, proposal: Record<string, any>, validated: ValidatedEdit[], files: ReturnType<typeof openTargets>, bank: string) {
  const visited = new Set<string>();
  const restored = new Map<string, number>();
  const unmatchedRepeats: Array<{ slot: string; line: string; info: { target: string; fullPath: string } }> = [];
  for (const { entry, info } of validated) {
    if (entry.unchanged === true) continue;
    const key = editKey(proposal.op, entry, false);
    const repeat = visited.has(key);
    visited.add(key);
    const res = revertOp(proposal.op, entry, files.read(info.fullPath), info);
    const line = matchNeedle(entryText(entry));
    const slot = `${info.fullPath}\0${line}`;
    if (res.changed) {
      files.write(info.fullPath, res.content);
      restored.set(slot, (restored.get(slot) ?? 0) + 1);
    } else if (proposal.op !== 'delete') {
      if (!repeat) throw cannotRevert(info.target);
      unmatchedRepeats.push({ slot, line, info });
    }
  }
  for (const { slot, line, info } of unmatchedRepeats) {
    const written = linesWrittenByAccept(bank, info.fullPath, line, learnTrailer(day, proposal.number));
    if ((restored.get(slot) ?? 0) < written) throw cannotRevert(info.target);
  }
}

function writtenEntry(op: string, entry: Record<string, any>, line: string | undefined): Record<string, any> {
  const { group, target, before = '', text = '' } = entry;
  const stored = { group, target, before, text };
  if (line === undefined) return op === 'delete' ? { ...stored, unchanged: true } : stored;
  return op === 'delete' && text ? { ...stored, text: line } : { ...stored, before: line };
}

function editRecord(op: string, res: OpResult): EditRecord {
  if (op === 'delete' && res.changed && typeof res.index === 'number' && typeof res.line === 'string') {
    return {
      written: true,
      index: res.index,
      line: res.line,
      prevLine: res.prevLine ?? null,
      nextLine: res.nextLine ?? null,
      heading: res.heading ?? null,
      priorCount: res.priorCount,
      eol: res.eol,
      trailingNewline: res.trailingNewline,
    };
  }
  return { written: res.changed };
}

function planApply(proposal: Record<string, any>, bank: string): TargetPlan & { entries: Array<Record<string, any>> } {
  assertTargetList(proposal);
  const { op } = proposal;
  const fileGroups = groupByKey(op, proposal.targets ?? [], true).map(variants => ({
    variants,
    info: variants.map(entry => checkEntry(entry, bank))[0],
  }));
  const files = openTargets(fileGroups.map(g => g.info), bank);
  const groups = op === 'edit'
    ? fileGroups.flatMap(({ variants, info }) => splitEditByMatchedLine(variants, splitLines(files.read(info.fullPath)).lines).map(part => ({ variants: part, info })))
    : fileGroups;
  const ordered: Array<{ entry: Record<string, any>; record: EditRecord; index: number }> = [];
  const editsByPath = new Map<string, Array<{ entry: Record<string, any>; record: EditRecord; index: number }>>();
  for (const { variants, info } of groups) {
    const chosen = pickVariant(op, variants, files.read(info.fullPath));
    const found = op === 'edit' && matchLineIndex(splitLines(files.read(info.fullPath)).lines, entryBefore(chosen)) !== -1;
    const written = found ? { ...chosen, text: variants[0].text } : chosen;
    const results = entriesLike(op, chosen, variants, isMeOnly(proposal)).map(() => {
      const res = applyOp(op, written, files.read(info.fullPath), info);
      if (res.changed) files.write(info.fullPath, res.content);
      return {
        changed: res.changed,
        entry: writtenEntry(op, written, res.line),
        record: editRecord(op, res),
        index: res.index ?? 0,
      };
    });
    const changed = results.filter(r => r.changed);
    const kept = changed.length ? changed : results;
    if (op === 'edit') editsByPath.set(info.fullPath, [...(editsByPath.get(info.fullPath) ?? []), ...kept]);
    else ordered.push(...kept);
  }
  const edits = op === 'edit'
    ? [...editsByPath.values()].flatMap(list => list.sort((a, b) => a.index - b.index))
    : ordered;
  return { writes: files.writes(), record: edits.map(e => e.record), entries: edits.map(e => e.entry) };
}

function planRevert(day: string, proposal: Record<string, any>, bank: string): TargetPlan {
  assertTargetList(proposal);
  const checked = acceptedEdits(proposal).map(entry => ({ entry, info: checkEntry(entry, bank) }));
  const files = openTargets(checked.map(c => c.info), bank);
  const record = recordedEdits(proposal, checked.length);
  if (record) revertRecordedTargets(proposal.op, checked, record, files);
  else revertLegacyTargets(day, proposal, checked, files, bank);
  return { writes: files.writes(), record: null };
}

function lockNamesForProposal(proposal: Record<string, any>) {
  const names = new Set<string>();
  for (const entry of proposal?.targets ?? []) {
    if (typeof entry?.group === 'string' && SAFE_NAME_RE.test(entry.group) && entry.group !== 'learn') {
      names.add(entry.group);
    }
    if (entry?.target === 'me.md') {
      names.add(ME_LOCK_NAME);
    }
  }
  return [...names].sort();
}

function withSortedGroupLocks<T>(names: string[], bank: string, fn: () => T): T {
  let run: () => T = fn;
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i];
    const next = run;
    run = () => withGroupWriteLock(name, bank, next);
  }
  return run();
}

function applySingleLocked(day: string, proposal: Record<string, any>, status: string, { reason, at, bank, onlyIfWaiting }: { reason?: string; at: string; bank: string; onlyIfWaiting: boolean }) {
  const prevStatus = proposal.decision?.status ?? 'waiting';
  if (onlyIfWaiting && prevStatus !== 'waiting') {
    return {
      number: proposal.number,
      ok: false,
      status: prevStatus,
      stale: true,
      message: `Đề xuất #${proposal.number} đã được xử lý (${prevStatus}).`,
    };
  }

  const nextDecision = { status, at, ...(reason ? { reason } : {}) };

  try {
    if (status === 'accepted') {
      if (prevStatus === 'accepted') {
        proposal.decision = nextDecision;
        return { number: proposal.number, ok: true, status };
      }
      const caseWrites = prevStatus === 'rejected'
        ? planCasesWrites(proposal, 'remove', at, bank)
        : [];
      let entries: Array<Record<string, any>> = [];
      const record = writeAndCommitDecision(day, proposal, bank, () => {
        const plan = planApply(proposal, bank);
        entries = plan.entries;
        return plan;
      }, caseWrites);
      proposal.decision = nextDecision;
      proposal.writtenDeduped = true;
      proposal.writtenCaseFold = true;
      if (record !== null) proposal.writtenEdits = record;
      if (proposal.op !== 'add') proposal.writtenEntries = entries;
      return { number: proposal.number, ok: true, status };
    }

    if (status === 'rejected') {
      if (prevStatus === 'rejected') {
        proposal.decision = nextDecision;
        return { number: proposal.number, ok: true, status };
      }
      const planWrites = prevStatus === 'accepted' ? () => planRevert(day, proposal, bank) : null;
      const caseWrites = planCasesWrites(proposal, 'add', at, bank);
      writeAndCommitDecision(day, proposal, bank, planWrites, caseWrites);
      proposal.decision = nextDecision;
      return { number: proposal.number, ok: true, status };
    }

    if (status === 'waiting') {
      const planWrites = prevStatus === 'accepted' ? () => planRevert(day, proposal, bank) : null;
      const caseWrites = prevStatus === 'rejected'
        ? planCasesWrites(proposal, 'remove', at, bank)
        : [];
      writeAndCommitDecision(day, proposal, bank, planWrites, caseWrites);
      proposal.decision = nextDecision;
      return { number: proposal.number, ok: true, status };
    }

    proposal.decision = nextDecision;
    return { number: proposal.number, ok: true, status };
  } catch (e) {
    const message = (e as Error).message;
    if (status === 'accepted' && prevStatus === 'waiting') {
      proposal.decision = { status: 'waiting', at, reason: message };
    }
    return { number: proposal.number, ok: false, status: proposal.decision?.status ?? prevStatus, message };
  }
}

/**
 * Processes every requested proposal number under fixed-order locks (sorted group write locks, then proposals lock).
 * Re-reads the day file inside the locks and never aborts remaining numbers when one fails.
 */
export function applyDecisionsBatch(
  day: string,
  { numbers, status, reason, at = new Date().toISOString() }: { numbers: number[]; status: string; reason?: string; at?: string },
  { bank = BANK, onlyIfWaiting = false }: { bank?: string; onlyIfWaiting?: boolean } = {}
) {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw new Error(`invalid day ${String(day)} (expected YYYY-MM-DD)`);
  }
  if (!PROPOSAL_STATUSES.includes(status)) {
    throw new Error(`invalid status ${String(status)} (expected ${PROPOSAL_STATUSES.join('|')})`);
  }
  if (!Array.isArray(numbers) || numbers.length === 0 || !numbers.every(n => Number.isInteger(n) && n >= 1)) {
    throw new Error('numbers must be a non-empty list of positive integers');
  }
  if (reason !== undefined && typeof reason !== 'string') {
    throw new Error('reason must be a string');
  }
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
    throw new Error(`invalid timestamp ${String(at)}`);
  }

  const file = proposalDayPath(day, bank);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
    const initialProposals = readDayFile(file, day);
    const initialByNumber = new Map(initialProposals.map(p => [p.number, p]));

    const lockNamesSet = new Set<string>();
    for (const n of numbers) {
      const p = initialByNumber.get(n);
      if (p) for (const name of lockNamesForProposal(p)) lockNamesSet.add(name);
    }
    const lockNames = [...lockNamesSet].sort();

    const outcome = withSortedGroupLocks(lockNames, bank, () =>
      withProposalsLock(bank, () => {
        if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
        const proposals = readDayFile(file, day);
        const byNumber = new Map(proposals.map(p => [p.number, p]));

        for (const n of numbers) {
          const p = byNumber.get(n);
          if (!p) continue;
          for (const name of lockNamesForProposal(p)) {
            if (!lockNamesSet.has(name)) return null;
          }
        }

        const results: Array<{ number: number; ok: boolean; status: string; message?: string; stale?: boolean }> = [];
        let dirty = false;

        for (const n of numbers) {
          const proposal = byNumber.get(n);
          if (!proposal) {
            results.push({ number: n, ok: false, status: 'missing', message: `unknown proposal number ${n} for day ${day}` });
            continue;
          }
          const beforeDecision = JSON.stringify(proposal.decision ?? null);
          const res = applySingleLocked(day, proposal, status, { reason, at, bank, onlyIfWaiting });
          if (JSON.stringify(proposal.decision ?? null) !== beforeDecision) dirty = true;
          results.push(res);
        }

        if (dirty) {
          writeDayFile(file, proposals);
          updateIndexForDay(day, proposals, bank);
        }

        return { ok: results.every(r => r.ok), results, proposals };
      })
    );

    if (outcome !== null) return outcome;
  }

  throw new Error(`proposals for day ${day} changed targets repeatedly while acquiring locks; retry`);
}

export function totalWaitingProposals({ bank = BANK }: { bank?: string } = {}) {
  const idx = readLearnIndex({ bank });
  let total = 0;
  for (const info of Object.values(idx.days)) {
    total += Number(info?.waiting) || 0;
  }
  return total;
}
