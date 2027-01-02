import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { cfg } from '../../bin/infra/config.ts';
import { bankDir } from '../../bin/infra/roots.ts';
import { DATE_RE } from '../../bin/infra/time.ts';
import {
  applyDecisionsBatch,
  proposalEdits,
  totalWaitingProposals,
  validateWriteTarget,
} from '../../bin/entity/learn-decisions.ts';
import {
  hydrateProposal,
  learnIndexPath,
  learnProposalsDir,
  listProposalDays,
  listProposalsByFile,
  proposalDayPath,
  readDayProposals,
  readLearnIndex,
  resolvePriorRejection,
} from '../../bin/entity/learn-proposals.ts';
import { invalid } from './clip.ts';
import { fileGitHistoryPage, gitHead, listUnapprovedFiles } from './learn-git.ts';
import type {
  LearnApplyError,
  LearnApplyRecsResponse,
  LearnDayResponse,
  LearnDayState,
  LearnDaySummary,
  LearnDaysResponse,
  LearnDecisionStatus,
  LearnFileKind,
  LearnFileResponse,
  LearnFileStatus,
  LearnFileSummary,
  LearnLine,
  LearnRecommendation,
  LearnSearchHit,
  LearnSearchResponse,
  LearnTarget,
} from '../protocol.ts';

const FORBIDDEN_DECIDE_FIELDS = ['text', 'before', 'path', 'target', 'content'];
const SNIPPET_BEFORE = 35;
const SNIPPET_AFTER = 90;

function stamp(path: string): string {
  try {
    const s = statSync(path);
    return `${path}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${path}:-`;
  }
}

function learnRev(bank: string): string {
  const parts = [stamp(learnIndexPath(bank)), stamp(learnProposalsDir(bank)), gitHead(bank)];
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}

const normRec = (v: unknown): LearnRecommendation | null => (v === 'accept' || v === 'reject' ? v : null);

const asObj = (input: unknown): Record<string, any> => (input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, any> : {});

function assertValidDay(day: unknown): void {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw invalid('Ngày không hợp lệ (cần YYYY-MM-DD)');
  }
}

function assertValidNumbers(numbers: unknown): number[] {
  if (!Array.isArray(numbers) || !numbers.every(n => Number.isInteger(n) && n >= 1)) {
    throw invalid('Số đề xuất không hợp lệ (cần danh sách số nguyên dương)');
  }
  return numbers;
}

function firstProposalDayFromIndex(idx: { days?: Record<string, unknown> }): string {
  const keys = Object.keys(idx?.days ?? {}).sort();
  return keys.length > 0 ? keys[0] : '';
}

const isFailedLine = (p: LearnLine): boolean => (p.decision?.status as string | undefined) === 'failed';

function dayState(count: number, waiting: number, failed: number): LearnDayState {
  if (count === 0) return 'empty';
  if (failed > 0) return 'failed';
  if (waiting === count) return 'waiting';
  if (waiting === 0) return 'done';
  return 'partly';
}

const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function dayProposalStats(day: string, bank: string): { accepted: number; rejected: number; tidy: boolean } {
  let accepted = 0;
  let rejected = 0;
  let tidy = false;
  try {
    if (!existsSync(proposalDayPath(day, bank))) return { accepted, rejected, tidy };
    for (const p of readDayProposals(day, { bank })) {
      const status = p?.decision?.status;
      if (status === 'accepted') accepted += 1;
      else if (status === 'rejected') rejected += 1;
      if (p?.kind === 'tidy') tidy = true;
    }
  } catch {
    return { accepted: 0, rejected: 0, tidy: false };
  }
  return { accepted, rejected, tidy };
}

function targetKind(target: string, bank: string): LearnFileKind {
  try {
    return validateWriteTarget(target, bank).kind;
  } catch {
    if (target === 'me.md') return 'me';
    if (/^groups\/[^/]+\/guide\.md$/.test(target)) return 'guide';
    return 'howto';
  }
}

function normalizeFileStatus(v: unknown): LearnFileStatus {
  return v === 'accepted' || v === 'rejected' || v === 'waiting' ? v : 'all';
}

function targetSearchFields(t: unknown): unknown[] {
  if (!t || typeof t !== 'object') return [];
  const entry = t as Record<string, unknown>;
  return [entry.text, entry.before, entry.ownerWords];
}

function sidebarTargetSearchFields(t: unknown): unknown[] {
  if (!t || typeof t !== 'object') return [];
  return [...targetSearchFields(t), (t as Record<string, unknown>).target];
}

function searchFields(p: Record<string, any>): unknown[] {
  const fields: unknown[] = [p.title, p.situation, p.rule, p.reason, p.ownerWords];
  for (const t of Array.isArray(p.targets) ? p.targets : []) fields.push(...targetSearchFields(t));
  return fields;
}

function findQueryField(fields: unknown[], q: string): string | undefined {
  return fields.find(v => typeof v === 'string' && v.toLowerCase().includes(q)) as string | undefined;
}

function proposalMatchesQuery(p: LearnLine, q: string): boolean {
  return !q || findQueryField(searchFields(p), q) !== undefined;
}

function sharedMonth(lines: LearnLine[]): string | null {
  const months = new Set(lines.map(p => String(p.day || '').slice(0, 7)));
  if (months.size !== 1) return null;
  return [...months][0] || null;
}

function targetFileExists(target: unknown, bank: string): boolean | undefined {
  if (typeof target !== 'string' || !target) return undefined;
  try {
    return existsSync(validateWriteTarget(target, bank).fullPath);
  } catch {
    return false;
  }
}

function withFileState(entries: LearnTarget[], bank: string): LearnTarget[] {
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const exists = targetFileExists(entry.target, bank);
    return exists === undefined ? entry : { ...entry, exists };
  });
}

function priorDecisionOf(p: Record<string, any>, bank: string) {
  const pd = p.priorDecision && typeof p.priorDecision === 'object' ? { ...p.priorDecision } : null;
  if (pd && pd.status !== 'rejected') return pd;
  const found = resolvePriorRejection(p, { bank });
  if (found) return { ...(pd ?? {}), ...found };
  return pd;
}

function mapProposal(raw: Record<string, any>, bank: string = bankDir()): LearnLine {
  const p = hydrateProposal(raw, bank);
  const rawTargets = Array.isArray(p.targets) ? p.targets : [];
  const priorDecision = priorDecisionOf(p, bank);
  return {
    day: p.day,
    number: p.number,
    op: p.op,
    title: p.title ?? null,
    situation: p.situation ?? null,
    rule: p.rule ?? null,
    reason: p.reason ?? null,
    recommendation: normRec(p.recommendation),
    ...(Array.isArray(p.answers) ? { answers: p.answers } : {}),
    ...(Array.isArray(p.evidenceIds) ? { evidenceIds: p.evidenceIds } : {}),
    ...(Array.isArray(p.sources) ? { sources: p.sources } : {}),
    ...(Array.isArray(p.notChecked) ? { notChecked: p.notChecked } : {}),
    ...(p.missingEvidence ? { missingEvidence: true as const } : {}),
    ...(Array.isArray(p.missingEvidenceRefs) && p.missingEvidenceRefs.length ? { missingEvidenceRefs: p.missingEvidenceRefs } : {}),
    ...(priorDecision ? { priorDecision } : {}),
    ...(typeof p.guidePointer === 'string' && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
    ...(typeof p.ownerWords === 'string' && p.ownerWords ? { ownerWords: p.ownerWords } : {}),
    decision: p.decision ?? { status: 'waiting' },
    targets: withFileState(rawTargets as LearnTarget[], bank),
    edits: withFileState(proposalEdits(p, bank) as LearnTarget[], bank),
  };
}

function makeSnippet(text: unknown, q: string): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  const at = clean.toLowerCase().indexOf(q);
  if (at < 0) return clean.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER);
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(clean.length, at + q.length + SNIPPET_AFTER);
  return clean.slice(start, end);
}

export function waitingLearnCount({ bank = bankDir() }: { bank?: string } = {}): number {
  try {
    return totalWaitingProposals({ bank });
  } catch {
    return 0;
  }
}

export function learnDays(input: unknown, { bank = bankDir() }: { bank?: string } = {}): LearnDaysResponse {
  const a = asObj(input);
  const pollMs = cfg('plugin.poll_ms');
  const rev = learnRev(bank);
  if (typeof a.rev === 'string' && a.rev && a.rev === rev) {
    return { unchanged: true, rev, pollMs };
  }
  const idx = readLearnIndex({ bank });
  const nextRev = learnRev(bank);
  const group = typeof a.group === 'string' ? a.group.trim() : '';
  const firstDay = firstProposalDayFromIndex(idx);
  const unapproved = listUnapprovedFiles({ bank, firstDay });

  const dayMap = new Map<string, LearnDaySummary>();
  for (const [day, info] of Object.entries(idx.days)) {
    const raw = asObj(info);
    if (typeof raw.error === 'string' && raw.error) {
      dayMap.set(day, { day, kind: 'learn', count: 0, waiting: 0, failed: 1, accepted: 0, rejected: 0, state: 'failed' });
      continue;
    }
    const count = Number(raw.count) || 0;
    const waiting = Number(raw.waiting) || 0;
    const failed = Number(raw.failed) || 0;
    const hasKind = typeof raw.kind === 'string';
    const hasCounts = finiteNumber(raw.accepted) && finiteNumber(raw.rejected);
    const stats = hasKind && hasCounts ? { accepted: 0, rejected: 0, tidy: false } : dayProposalStats(day, bank);
    const kind = raw.kind === 'tidy' ? 'tidy' : raw.kind === 'learn' ? 'learn' : (stats.tidy ? 'tidy' : 'learn');
    const accepted = hasCounts ? raw.accepted : stats.accepted;
    const rejected = hasCounts ? raw.rejected : stats.rejected;
    dayMap.set(day, { day, kind, count, waiting, failed, accepted, rejected, state: dayState(count, waiting, failed) });
  }
  const days = [...dayMap.values()].sort((x, y) => y.day.localeCompare(x.day));

  const totalWaiting = days.reduce((sum, d) => sum + d.waiting, 0);

  const fileMap = new Map<string, LearnFileSummary>();
  for (const [target, refs] of Object.entries(idx.byFile)) {
    fileMap.set(target, { target, kind: targetKind(target, bank), count: Array.isArray(refs) ? refs.length : 0, unapproved: 0 });
  }
  for (const f of unapproved.files) {
    const cur = fileMap.get(f.target);
    if (cur) cur.unapproved = f.unapprovedCount;
    else fileMap.set(f.target, { target: f.target, kind: targetKind(f.target, bank), count: 0, unapproved: f.unapprovedCount });
  }

  let files = [...fileMap.values()]
    .filter(f => f.count > 0 || f.unapproved > 0)
    .sort((x, y) => {
      if (x.target === 'me.md') return -1;
      if (y.target === 'me.md') return 1;
      return x.target.localeCompare(y.target);
    });

  if (group === '__me__') {
    files = files.filter(f => f.target === 'me.md');
  } else if (group) {
    files = files.filter(f => f.target === 'me.md' || f.target.startsWith(`groups/${group}/`));
  }

  return {
    unchanged: false,
    rev: nextRev,
    pollMs,
    totalWaiting,
    neverRun: Object.keys(idx.days).length === 0 && days.length === 0,
    days,
    files,
  };
}

export function learnDay(input: unknown, { bank = bankDir() }: { bank?: string } = {}): LearnDayResponse {
  const a = asObj(input);
  const day = a.day;
  assertValidDay(day);
  const idx = readLearnIndex({ bank });
  const firstDay = firstProposalDayFromIndex(idx);
  const unapproved = listUnapprovedFiles({ bank, firstDay }).byDay[day] ?? [];
  if (!existsSync(proposalDayPath(day, bank))) {
    return {
      day,
      state: dayState(0, 0, 0),
      count: 0,
      waiting: 0,
      failed: 0,
      recommendedCount: 0,
      lines: [],
      unapproved,
    };
  }
  const lines = readDayProposals(day, { bank }).map(p => mapProposal(p, bank));
  const count = lines.length;
  const waiting = lines.filter(p => (p.decision?.status as LearnDecisionStatus | undefined) === 'waiting').length;
  const failed = lines.filter(isFailedLine).length;
  const recommendedCount = lines.filter(
    p => (p.decision?.status as LearnDecisionStatus | undefined) === 'waiting' && (p.recommendation === 'accept' || p.recommendation === 'reject')
  ).length;
  return {
    day,
    state: dayState(count, waiting, failed),
    count,
    waiting,
    failed,
    recommendedCount,
    lines,
    unapproved,
  };
}

export function learnFile(input: unknown, { bank = bankDir() }: { bank?: string } = {}): LearnFileResponse {
  const a = asObj(input);
  const target = a.target;
  try {
    validateWriteTarget(target, bank);
  } catch (e) {
    throw invalid((e as Error).message);
  }
  const idx = readLearnIndex({ bank });
  const firstDay = firstProposalDayFromIndex(idx);
  const offset = Math.max(0, Number(a.offset) || 0);
  const limit = Math.min(100, Math.max(1, Number(a.limit) || 20));
  const rawNextLimit = a.nextLimit === undefined || a.nextLimit === null ? limit : Number(a.nextLimit);
  const nextLimit = Number.isInteger(rawNextLimit) && rawNextLimit > 0 ? rawNextLimit : limit;
  const status = normalizeFileStatus(a.status);
  const q = typeof a.q === 'string' ? a.q.trim().toLowerCase() : '';
  const gitOffset = Math.max(0, Number(a.gitOffset) || 0);
  const rawGitLimit = a.gitLimit === undefined || a.gitLimit === null ? 10 : Number(a.gitLimit);
  const gitLimit = Number.isFinite(rawGitLimit) ? Math.min(100, Math.max(1, Math.round(rawGitLimit))) : 10;
  const allProposals = listProposalsByFile(target, { bank }).map(p => mapProposal(p, bank));
  const matchingQuery = q ? allProposals.filter(p => proposalMatchesQuery(p, q)) : allProposals;
  const statusCounts = { all: matchingQuery.length, accepted: 0, rejected: 0, waiting: 0 };
  for (const p of matchingQuery) {
    const st = p.decision?.status;
    if (st === 'accepted') statusCounts.accepted += 1;
    else if (st === 'rejected') statusCounts.rejected += 1;
    else if (st === 'waiting') statusCounts.waiting += 1;
  }
  const filtered = status === 'all' ? matchingQuery : matchingQuery.filter(p => p.decision?.status === status);
  const total = filtered.length;
  const lines = filtered.slice(offset, offset + limit);
  const nextMonth = sharedMonth(filtered.slice(offset + limit, offset + limit + nextLimit));
  const historyPage = fileGitHistoryPage(target, { bank, proposals: allProposals, limit: gitLimit, offset: gitOffset, firstDay });
  return {
    target,
    total,
    offset,
    limit,
    nextOffset: offset + lines.length,
    lines,
    statusCounts,
    history: historyPage.entries,
    historyHasMore: historyPage.hasMore,
    hasMore: offset + limit < total,
    nextMonth,
    fileTotal: allProposals.length,
  };
}

export function learnSearch(input: unknown, { bank = bankDir() }: { bank?: string } = {}): LearnSearchResponse {
  const a = asObj(input);
  const q = String(a.q ?? '').trim().toLowerCase();
  const group = String(a.group ?? '').trim();
  if (!q) return { total: 0, results: [] };

  const days = listProposalDays({ bank });
  const results: LearnSearchHit[] = [];
  for (const { day } of days) {
    if (!existsSync(proposalDayPath(day, bank))) continue;
    let proposals: Array<Record<string, any>>;
    try {
      proposals = readDayProposals(day, { bank });
    } catch {
      continue;
    }
    for (const raw of proposals) {
      const p = hydrateProposal(raw, bank);
      const targets = Array.isArray(p.targets) ? p.targets : [];
      const matchingTargets = group === '__me__'
        ? targets.filter(t => t?.target === 'me.md')
        : group
          ? targets.filter(t => t?.group === group || String(t?.target ?? '').startsWith(`groups/${group}/`))
          : targets;
      if (group && matchingTargets.length === 0) continue;

      const metaHit = findQueryField(searchFields({ ...p, targets: [] }), q);

      let targetHitEntry: any = null;
      let targetHitText = '';
      for (const t of matchingTargets) {
        const found = findQueryField(sidebarTargetSearchFields(t), q);
        if (found) {
          targetHitEntry = t;
          targetHitText = found;
          break;
        }
      }

      if (!metaHit && !targetHitText) continue;
      const firstTarget = targetHitEntry ?? matchingTargets[0] ?? targets[0] ?? {};
      results.push({
        day: p.day ?? day,
        number: p.number,
        op: p.op,
        status: p.decision?.status ?? 'waiting',
        title: p.title ?? null,
        target: firstTarget.target ?? '',
        group: firstTarget.group ?? '',
        snippet: makeSnippet(metaHit ?? targetHitText, q),
      });
    }
  }
  const max = cfg('plugin.search_results_max');
  return { total: results.length, results: results.slice(0, max) };
}

export function learnDecide(input: unknown, { bank = bankDir() }: { bank?: string } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('learnDecide: input must be an object');
  }
  const a = input as Record<string, any>;
  for (const field of FORBIDDEN_DECIDE_FIELDS) {
    if (Object.hasOwn(a, field) && a[field] !== undefined) {
      throw invalid(`learnDecide: forbidden field ${field}`);
    }
  }
  const { day, number, status } = a;
  assertValidDay(day);
  if (!Number.isInteger(number) || number < 1) {
    throw invalid('learnDecide: number must be a positive integer');
  }
  if (status !== 'accepted' && status !== 'rejected') {
    throw invalid("learnDecide: status must be 'accepted' or 'rejected'");
  }
  try {
    const batch = applyDecisionsBatch(day, { numbers: [number], status }, { bank, onlyIfWaiting: true });
    const res = batch.results[0];
    if (!res?.ok) {
      return {
        ok: false,
        day,
        number,
        ...(res?.stale ? { stale: true as const } : {}),
        message: res?.message || `Đề xuất #${number} thất bại.`,
      };
    }
    return { ok: true, day, number, status };
  } catch (e) {
    return { ok: false, day, number, message: (e as Error).message };
  }
}

export function learnApplyRecs(input: unknown, { bank = bankDir() }: { bank?: string } = {}): LearnApplyRecsResponse {
  const a = asObj(input);
  const { day } = a;
  assertValidDay(day);
  const numbers = new Set(assertValidNumbers(a.numbers));
  if (!existsSync(proposalDayPath(day, bank))) {
    return { ok: true, day, applied: [], skipped: 0, errors: [] };
  }
  const proposals = readDayProposals(day, { bank });
  const waiting = proposals.filter(p => p.decision?.status === 'waiting' && numbers.has(p.number));
  const applied: number[] = [];
  const errors: LearnApplyError[] = [];
  let skipped = 0;

  for (const p of waiting) {
    const rec = normRec(p.recommendation);
    if (!rec) {
      skipped += 1;
      continue;
    }
    const status = rec === 'accept' ? 'accepted' : 'rejected';
    try {
      const batch = applyDecisionsBatch(day, { numbers: [p.number], status }, { bank, onlyIfWaiting: true });
      const res = batch.results[0];
      if (res?.ok) applied.push(p.number);
      else errors.push({ number: p.number, message: res?.message || `Đề xuất #${p.number} thất bại.` });
    } catch (e) {
      errors.push({ number: p.number, message: (e as Error).message });
    }
  }

  return { ok: errors.length === 0, day, applied, skipped, errors };
}
