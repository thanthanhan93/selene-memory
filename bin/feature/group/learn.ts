// Group learn: reads owner messages and inbox items, asks the model and writes proposals and reports.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bankDir } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, writeAtomic } from '../../infra/fs.ts';
import { today } from '../../infra/time.ts';
import { usageError } from '../../infra/help.ts';
import { isRecord } from '../../infra/util.ts';
import { cacheRoot, initCacheDir } from '../../entity/cache.ts';
import {
  readGroups, readCases, casesPath,
  snapshotInboxRaw, snapshotInboxItems, clearProcessedInbox,
  withGroupWriteLock, missingGroupError, groupNames, type GroupConfig,
} from '../../entity/group-memory.ts';
import {
  readCursor, writeCursor, dedupeIssues, attachPendingSince,
  mergeSeen, messageFingerprint, legacyMessageFingerprints,
} from '../../entity/learn-cursor.ts';
import { readOwnerMessages } from '../../entity/owner-messages.ts';
import { buildOwnerEvent, evRefFor, storeEvidence, updateEventGroupState, pruneUnusedEvidence } from '../../entity/owner-events.ts';
import { listAllProposals, recordProposalsWithRefs, orderDayProposals, resolveDecisionHistory, referencedEvidenceRefs, withProposalsLock } from '../../entity/learn-proposals.ts';
import { classifyCorrectionIncident, recordCorrectionIncident } from '../../entity/learn-incidents.ts';
import { LEARN_RECEIPT_VERSION, writeReceipt } from '../../entity/learn-receipt.ts';
import {
  DEFAULT_PROMPTS_DIR, loadLearnPrompts, askModel, parseModelSpec, addTokens,
  buildInGroup, scanMessages, sortDirectives, clipText, oneLine, groupTopicOptions, groupRepoLabels,
  type AskFn, type LearnMessage, type LearnInboxItem, type LearnFile, type ScanFlag, type ScanPick, type ScanUnprocessed,
  type SortEvent, type SortPoint, type SortUnprocessed, type Tokens, type PriorDecision, type ModelSpec, type TopicOption,
} from './learn-model.ts';
import { loadFiles, applyPoints, type ApplyResult } from './learn-apply.ts';

const LEARN_USAGE = 'usage: bank group learn [--group <name>] [--dry] [--since <iso|Nd|Nh>] [--now <iso>]';
const firstRunSinceMs = (nowMs: number) => nowMs - cfg('group_memory.first_run_window_ms');

type InboxItem = ReturnType<typeof snapshotInboxItems>['items'][number];
type InboxWithRefs = InboxItem & { sourceId: string; evidenceRef: string };
type LinkedInboxItem = InboxItem & { linkedSourceId: string };
type MalformedInboxLine = { line: string; idx: number };
type PendingIssue = ReturnType<typeof dedupeIssues>[number];
type Cursor = NonNullable<ReturnType<typeof readCursor>>;
type ReaderFn = (opts: { inGroup: (cwd: string) => boolean; sinceMs: number; untilMs: number; retry: PendingIssue[]; onIssue: (issue: PendingIssue) => void }) => LearnMessage[];
type SharedScanEntry = { result: 'keep' | 'skip'; words: string; lesson: string; pages: string[]; repos: string[] };
type SharedScanCache = Map<string, SharedScanEntry>;
type WriteReportFn = (result: LearnResult) => void;
type CommitResult = { error: string } | { created: Array<{ day: string; number: number }>; updated: Array<{ day: string; number: number }>; incidentRecorded: boolean[] };
type LearnRunResolution =
  | { errorCode: number }
  | { dry: boolean; nowMs: number; sinceMs: number | undefined; names: string[]; peersByGroup: Map<string, string[]> };
type RunOneGroupStep =
  | { errorCode: number; error: string; previouslyCommitted?: ProposalRef[]; result?: LearnResult }
  | { result: LearnResult };
type OutputPart = string | (() => string);
interface LearnPrompts { scan: string; sort: string }
interface ReportChange { id: string; file: string; before: string; after: string; words: string; reply: string }
interface ReportMeProposal { line: string; words: string; reply: string }
interface ReportUnsure { text: string; words: string; reply: string }
interface ReportFact { text: unknown; words: string; reply: string }
interface ReportRepeat { rule: string | null; file: string; words: string; counted: boolean }
interface ReportCounts { messagesRead: number; skippedByScan: number; sentToSort: number; inboxLines: number; linkedRemoved: number }
type IncidentOutcome = ReturnType<typeof classifyCorrectionIncident>
interface Handoff { id: string; toGroup: unknown; reason: unknown; words: string; reply: string }
interface HandoffWithKey extends Handoff { msgKey: string }
interface ProposalRef { day: unknown; number: unknown }
type ProposalRefEntry = { day: string; number: number };
export interface LearnResult {
  group: string;
  report: string;
  renderReport?: (unsure: ReportUnsure[], incidentRecorded?: boolean[]) => string;
  incidentRecorded?: boolean[];
  diff: string;
  cost: number;
  tokens: Tokens | null;
  hasCost: boolean;
  changed: string[];
  meProposals: ReportMeProposal[];
  unsure: ReportUnsure[];
  issues: PendingIssue[];
  handoffs: Array<Handoff & { msgKey?: string }>;
  acceptedMsgKeys: string[];
  createdRefs: ProposalRefEntry[];
  updatedRefs: ProposalRefEntry[];
  previouslyCommitted: ProposalRef[];
  incomplete?: boolean;
  incompleteReasons?: string[];
  hadInput?: boolean;
  proposalDay?: string;
  error?: string;
}

function diffLines(before: string, after: string): string {
  const toLines = (t: string) => (t === '' ? [] : String(t).replace(/\n$/, '').split('\n'));
  const a = toLines(before), b = toLines(after);
  const bCount = new Map<string, number>();
  for (const l of b) bCount.set(l, (bCount.get(l) || 0) + 1);
  const removed: string[] = [];
  for (const l of a) {
    const c = bCount.get(l) || 0;
    if (c > 0) bCount.set(l, c - 1);
    else removed.push(l);
  }
  const aCount = new Map<string, number>();
  for (const l of a) aCount.set(l, (aCount.get(l) || 0) + 1);
  const added: string[] = [];
  for (const l of b) {
    const c = aCount.get(l) || 0;
    if (c > 0) aCount.set(l, c - 1);
    else added.push(l);
  }
  return [...removed.map(l => `- ${l}\n`), ...added.map(l => `+ ${l}\n`)].join('');
}

const clipReply = (reply: unknown) => oneLine(reply).slice(-cfg('group_memory.report_reply_max_chars'));

function replyLine(reply: unknown): string {
  const tail = clipReply(reply);
  return `agent reply: ${tail ? JSON.stringify(tail) : 'none'}`;
}

function repeatLine(r: ReportRepeat): string {
  const words = `(owner words: "${oneLine(r.words)}")`;
  if (!r.rule) return `- no existing rule ${words} - not counted as a repeat record`;
  return `- ${oneLine(r.rule)} in ${r.file} ${words} - ${r.counted ? 'counted as a repeat record' : 'not counted as a repeat record'}`;
}

function buildReport({ name, untilMs, files, changes, meProposals, unsure, unsureBy, facts = [], issues = [], dropped = [], repeats = [], counts, proposeOnly = false }: {
  name: string;
  untilMs: number;
  files: Map<string, LearnFile>;
  changes: ReportChange[];
  meProposals: ReportMeProposal[];
  unsure: ReportUnsure[];
  unsureBy: Map<string, string>;
  facts?: ReportFact[];
  issues?: PendingIssue[];
  dropped?: ApplyResult['dropped'];
  repeats?: ReportRepeat[];
  counts: ReportCounts;
  proposeOnly?: boolean;
}): string {
  const lines = [
    `# Learning report ${name} ${today(new Date(untilMs))}`,
    `Messages: ${counts.messagesRead} read, ${counts.skippedByScan} skipped by scan, ${counts.sentToSort} sent to sort.`,
    `Inbox lines: ${counts.inboxLines} read, ${counts.linkedRemoved} removed with a skipped message.`,
    `Facts: ${facts.length}; unclear: ${unsure.length}.`,
  ];
  const hasBody = changes.length + meProposals.length + unsure.length + facts.length + issues.length + dropped.length + repeats.length > 0;
  for (const ch of changes) {
    lines.push(proposeOnly ? `- ${ch.file} (proposed, not applied)` : `- ${ch.file}`);
    lines.push(`  - before: ${oneLine(ch.before || '(none)')}`);
    lines.push(`    after: ${oneLine(ch.after || '(none)')}`);
    lines.push(`    ${replyLine(ch.reply)}`);
    lines.push(`    owner words: "${oneLine(ch.words)}"`);
    lines.push(`    unsure: ${unsureBy.has(ch.id) ? oneLine(unsureBy.get(ch.id)) : 'none'}`);
  }
  if (dropped.length) {
    lines.push('## Dropped points');
    for (const d of dropped) lines.push(`- ${oneLine(d.reason)} (owner words: "${oneLine(d.words)}")`);
  }
  if (repeats.length) {
    lines.push('## Repeats');
    for (const r of repeats) lines.push(repeatLine(r));
  }
  if (facts.length) {
    lines.push('## Facts the owner stated');
    for (const f of facts) lines.push(`- ${oneLine(f.text)} (owner words: "${oneLine(f.words)}")`, `  - ${replyLine(f.reply)}`);
  }
  for (const p of meProposals) lines.push(`- me.md proposal (not applied): ${oneLine(p.line)} (owner words: "${oneLine(p.words)}")`, `  - ${replyLine(p.reply)}`);
  for (const u of unsure) lines.push(`- unsure: ${oneLine(u.text)} (owner words: "${oneLine(u.words)}")`, `  - ${replyLine(u.reply)}`);
  if (issues.length) {
    lines.push('## Unreadable records');
    for (const i of issues) lines.push(`- ${i.cli} ${i.sid}${i.cwd ? ` in ${i.cwd}` : ''}: ${i.reason} (will be retried next run)`);
  }
  const finalGuide = files.get('guide')?.text ?? '';
  const max = cfg('group_memory.guide_max_chars');
  if (finalGuide.length > max) lines.push(`- note: guide.md is ${finalGuide.length} characters (over ${max})`);
  if (!hasBody) lines.push(`${name}: Nothing changed.`);
  return lines.join('\n');
}

function prepareLearnContext({ name, bank, nowMs, sinceMs }: { name: string; bank: string; nowMs: number; sinceMs?: number }) {
  const untilMs = nowMs;
  const at = new Date(untilMs).toISOString();
  const prevCursor = readCursor(name, bank);
  const resolvedSince = sinceMs === undefined ? (prevCursor ? prevCursor.lastRunAtMs : firstRunSinceMs(nowMs)) : sinceMs;
  const resolvedSinceIso = new Date(resolvedSince).toISOString();
  const advanceLastRunAt = sinceMs === undefined || prevCursor === null || sinceMs <= prevCursor.lastRunAtMs;
  const prevRuns = prevCursor?.runs ?? 0;
  const runNumber = prevRuns + 1;
  const prevPending = prevCursor?.pending ?? [];
  const prevSeen = prevCursor?.seen ?? [];
  const prevSeenSet = new Set(prevSeen);
  const group = readGroups(bank).find(g => g.name === name);
  if (!group) throw new Error(missingGroupError(name, bank));
  return {
    untilMs, at, prevCursor, resolvedSince, resolvedSinceIso,
    advanceLastRunAt, prevRuns, runNumber, prevPending, prevSeen, prevSeenSet,
    group, proposeOnly: true,
  };
}

const eventSourceId = (m: LearnMessage): string => (typeof m.sourceId === 'string' && m.sourceId)
  ? m.sourceId
  : `${m.cli}:${m.session ?? m.sid ?? 'unknown'}:${m.sourceEventId ?? messageFingerprint(m)}`;

function findSourceLinkMatch(link: InboxItem['sourceLink'], messages: LearnMessage[]): LearnMessage | null {
  if (!link) return null;
  for (const m of messages) {
    const sid = eventSourceId(m);
    if (link.sourceId && sid === link.sourceId) return m;
    if (link.session && link.sourceEventId && (m.session ?? m.sid) === link.session && m.sourceEventId === link.sourceEventId) {
      return m;
    }
  }
  return null;
}

function linkedItemOutcome(it: LinkedInboxItem, messagesBySourceId: Map<string, LearnMessage>, flaggedNs: Set<number>, unprocessedScanNs: Set<number>, unprocessedSortById: Map<string, SortUnprocessed>, processedIds: Set<string>): { resolved: boolean; errorCode: string | undefined } {
  const m = messagesBySourceId.get(it.linkedSourceId);
  if (!m) return { resolved: true, errorCode: undefined };
  if (unprocessedScanNs.has(m.n)) return { resolved: false, errorCode: 'scan_unprocessed' };
  const sortItem = unprocessedSortById.get(String(m.n));
  if (sortItem) return { resolved: false, errorCode: sortItem.code || 'sort_unprocessed' };
  if (flaggedNs.has(m.n) && !processedIds.has(String(m.n))) return { resolved: false, errorCode: 'flag_unprocessed' };
  return { resolved: true, errorCode: undefined };
}

function loadGroupInputs({ name, bank, group, reader, resolvedSince, untilMs, prevPending, prevSeenSet, resolvedSinceIso }: {
  name: string;
  bank: string;
  group: GroupConfig;
  reader: ReaderFn;
  resolvedSince: number;
  untilMs: number;
  prevPending: PendingIssue[];
  prevSeenSet: Set<string>;
  resolvedSinceIso: string;
}) {
  const snapshotRaw = snapshotInboxRaw(name, bank);
  const { items: rawInboxItems, malformed } = snapshotInboxItems(name, snapshotRaw);
  const files = loadFiles(name, bank);
  const inGroup = buildInGroup(group);
  const issues: PendingIssue[] = [];
  const rawMessages = reader({ inGroup, sinceMs: resolvedSince, untilMs: untilMs + 1, retry: prevPending, onIssue: (i: PendingIssue) => issues.push(i) });
  const isSeen = (r: LearnMessage) => prevSeenSet.has(messageFingerprint(r))
    || legacyMessageFingerprints(r).some(fp => prevSeenSet.has(fp));
  const messages = rawMessages.filter(r => !isSeen(r));
  const linkedInboxItems: LinkedInboxItem[] = [];
  const inboxItems: InboxItem[] = [];
  for (const it of rawInboxItems) {
    const matched = findSourceLinkMatch(it.sourceLink, rawMessages);
    if (matched) linkedInboxItems.push({ ...it, linkedSourceId: eventSourceId(matched) });
    else inboxItems.push(it);
  }
  const pendingIssues: PendingIssue[] = attachPendingSince(dedupeIssues(issues), prevPending, resolvedSinceIso);
  return { snapshotRaw, inboxItems, linkedInboxItems, malformed, files, rawMessages, messages, pendingIssues };
}

function pruneMessageCopies(bank: string, nowMs: number): void {
  try {
    const days = Number(cfg('group_memory.message_copy_days'));
    if (!Number.isFinite(days) || days < 0) return;
    withProposalsLock(bank, () => pruneUnusedEvidence(bank, {
      keepRefs: referencedEvidenceRefs(bank),
      maxAgeMs: days * 86400000,
      nowMs,
    }));
  } catch (e) {
    console.error(`bank: group learn: prune message copies: ${(e as Error).message}`);
  }
}

function runNoInputOutcome({ name, bank, dry, untilMs, at, advanceLastRunAt, prevCursor, prevRuns, prevSeen, files, malformed, pendingIssues, previouslyCommitted, writeReport }: {
  name: string;
  bank: string;
  dry: boolean;
  untilMs: number;
  at: string;
  advanceLastRunAt: boolean;
  prevCursor: Cursor | null;
  prevRuns: number;
  prevSeen: string[];
  files: Map<string, LearnFile>;
  malformed: MalformedInboxLine[];
  pendingIssues: PendingIssue[];
  previouslyCommitted: ProposalRef[];
  writeReport?: WriteReportFn;
}): LearnResult {
  const unsure: ReportUnsure[] = malformed.map(m => ({ text: 'malformed inbox line kept', words: clipText(m.line, 200), reply: '' }));
  const report = buildReport({
    name, untilMs, files, changes: [], meProposals: [], unsure, unsureBy: new Map(), issues: pendingIssues,
    counts: { messagesRead: 0, skippedByScan: 0, sentToSort: 0, inboxLines: malformed.length, linkedRemoved: 0 },
  });
  const result: LearnResult = {
    group: name, report, diff: '', cost: 0, tokens: null, hasCost: true,
    changed: [], meProposals: [], unsure, issues: pendingIssues, handoffs: [], acceptedMsgKeys: [],
    createdRefs: [], updatedRefs: [], previouslyCommitted,
  };
  if (!dry) {
    writeReport?.(result);
    const nextLastRunAt = advanceLastRunAt ? at : new Date(prevCursor ? prevCursor.lastRunAtMs : Date.now()).toISOString();
    writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost: 0, runs: prevRuns, pending: pendingIssues, seen: prevSeen });
    pruneMessageCopies(bank, untilMs);
  }
  return result;
}

async function runModelPasses({ name, bank, group, messages, inboxItems, files, ask, otherGroups, priorDecisions, prompts, scanSpec, sortSpec, sharedScanCache }: {
  name: string;
  bank: string;
  group: GroupConfig;
  messages: LearnMessage[];
  inboxItems: InboxWithRefs[];
  files: Map<string, LearnFile>;
  ask: AskFn;
  otherGroups: string[];
  priorDecisions: PriorDecision[];
  prompts: LearnPrompts;
  scanSpec: ModelSpec;
  sortSpec: ModelSpec;
  sharedScanCache: SharedScanCache | null;
}) {
  let cost = 0;
  let tokens: Tokens | null = null;
  let hasCost = false;
  const flags: ScanFlag[] = [];
  const unprocessedScan: ScanUnprocessed[] = [];
  const ownOptions = groupTopicOptions(files);
  const ownTopics = new Set(ownOptions.map(t => t.name));
  const ownRepos = new Set(groupRepoLabels(group));
  const offeredTopicMap = new Map<string, TopicOption>(ownOptions.map(t => [`${t.name}\0${t.line}`, t]));
  const offeredRepos = new Set(ownRepos);
  let groups: GroupConfig[] = [];
  try { groups = readGroups(bank); }
  catch (e) { console.error(`bank: group learn: ${name}: ${(e as Error).message}`); }
  for (const peerName of otherGroups) {
    const peer = groups.find(g => g.name === peerName);
    if (!peer) continue;
    for (const t of groupTopicOptions(loadFiles(peerName, bank))) offeredTopicMap.set(`${t.name}\0${t.line}`, t);
    for (const r of groupRepoLabels(peer)) offeredRepos.add(r);
  }
  const offeredTopics = [...offeredTopicMap.values()].sort((a, b) => a.name.localeCompare(b.name) || a.line.localeCompare(b.line));
  const filterPages = (pages: string[]) => pages.filter(p => ownTopics.has(p));
  const filterRepos = (repos: string[]) => repos.filter(r => ownRepos.has(r));
  let inboxPicks = new Map<string, ScanPick>();
  if (messages.length || inboxItems.length) {
    const uncached: LearnMessage[] = [];
    for (const m of messages) {
      const sid = eventSourceId(m);
      const hit = sharedScanCache?.get(sid);
      if (sharedScanCache && sharedScanCache.has(sid)) {
        if (hit?.result === 'keep') {
          flags.push({ n: m.n, words: hit.words, lesson: hit.lesson, pages: filterPages(hit.pages), repos: filterRepos(hit.repos) });
        }
      } else {
        uncached.push(m);
      }
    }
    if (uncached.length || inboxItems.length) {
      const scan = await scanMessages({
        messages: uncached, inboxItems, group,
        topics: offeredTopics, repos: [...offeredRepos].sort(),
        ask, scanProse: prompts.scan, scanSpec,
      });
      cost += scan.cost;
      tokens = addTokens(tokens, scan.tokens);
      hasCost ||= Boolean(scan.hasCost);
      unprocessedScan.push(...(scan.unprocessed ?? []));
      for (const f of scan.flags) {
        flags.push({ n: f.n, words: f.words, lesson: f.lesson, pages: filterPages(f.pages), repos: filterRepos(f.repos) });
      }
      inboxPicks = new Map([...scan.inboxPicks].map(([id, pick]) => [id, { pages: filterPages(pick.pages), repos: filterRepos(pick.repos) }]));
      if (sharedScanCache) {
        const flagByN = new Map<number, ScanFlag>(scan.flags.map(f => [f.n, f]));
        const unprocNs = new Set<number>((scan.unprocessed ?? []).map(u => u.n));
        for (const m of uncached) {
          if (unprocNs.has(m.n)) continue;
          const sid = eventSourceId(m);
          const f = flagByN.get(m.n);
          sharedScanCache.set(sid, f
            ? { result: 'keep', words: f.words, lesson: f.lesson, pages: f.pages, repos: f.repos }
            : { result: 'skip', words: '', lesson: '', pages: [], repos: [] });
        }
      }
    }
    flags.sort((a, b) => a.n - b.n);
  }
  const cases = readCases(name, bank);
  let events: SortEvent[] = [];
  let points: SortPoint[] = [];
  let unprocessedSort: SortUnprocessed[] = [];
  let checkedCorrectionIds: string[] = [];
  if (flags.length || inboxItems.length) {
    const sorted = await sortDirectives({
      name, bank, group, messages, flags, inboxItems, inboxPicks, files, cases, ask,
      otherGroups, priorDecisions, sortProse: prompts.sort, sortSpec,
    });
    cost += sorted.cost;
    tokens = addTokens(tokens, sorted.tokens);
    hasCost ||= Boolean(sorted.hasCost);
    events = sorted.events;
    points = sorted.points;
    unprocessedSort = sorted.unprocessed ?? [];
    checkedCorrectionIds = sorted.checkedCorrectionIds;
  }
  return { flags, unprocessedScan, unprocessedSort, cases, events, points, cost, tokens, hasCost, checkedCorrectionIds };
}

function summarizeRun({ name, untilMs, dry, proposeOnly, files, messages, flags, unprocessedScan = [], unprocessedSort = [], inboxItems, linkedInboxItems = [], malformed, snapshotRaw, applied, pendingIssues, prevSeen, cost, tokens, hasCost }: {
  name: string;
  untilMs: number;
  dry: boolean;
  proposeOnly: boolean;
  files: Map<string, LearnFile>;
  messages: LearnMessage[];
  flags: ScanFlag[];
  unprocessedScan?: ScanUnprocessed[];
  unprocessedSort?: SortUnprocessed[];
  inboxItems: InboxWithRefs[];
  linkedInboxItems?: LinkedInboxItem[];
  malformed: MalformedInboxLine[];
  snapshotRaw: string[];
  applied: ApplyResult;
  pendingIssues: PendingIssue[];
  prevSeen: string[];
  cost: number;
  tokens: Tokens | null;
  hasCost: boolean;
}) {
  const processedIds = applied.processedIds;
  const byN = new Map<number, LearnMessage>(messages.map(m => [m.n, m]));
  const handoffIds = new Set<string>(applied.handoffs.map(h => h.id));
  const handoffs: HandoffWithKey[] = applied.handoffs.map(h => {
    const m = /^\d+$/.test(h.id) ? byN.get(Number(h.id)) : undefined;
    return { ...h, msgKey: m ? messageFingerprint(m) : '' };
  });
  const flaggedNs = new Set<number>(flags.map(f => f.n));
  const unprocessedScanNs = new Set<number>(unprocessedScan.map(u => u.n));
  const unprocessedSortIds = new Set<string>(unprocessedSort.map(u => String(u.id)));
  const newlySeen: string[] = [];
  const acceptedMsgKeys: string[] = [];
  for (const m of messages) {
    if (unprocessedScanNs.has(m.n) || unprocessedSortIds.has(String(m.n))) continue;
    const id = String(m.n);
    const fp = messageFingerprint(m);
    if (!flaggedNs.has(m.n)) {
      newlySeen.push(fp);
    } else if (processedIds.has(id)) {
      newlySeen.push(fp);
      if (!handoffIds.has(id)) acceptedMsgKeys.push(fp);
    }
  }
  const nextSeen = mergeSeen(prevSeen, newlySeen);
  const keptInbox = inboxItems.filter(it => !processedIds.has(it.id) || unprocessedSortIds.has(it.id));
  const unprocessedFlags = flags.filter(f => !processedIds.has(String(f.n)) || unprocessedSortIds.has(String(f.n)));
  const warnings: ReportUnsure[] = [
    ...keptInbox.map(it => ({ text: 'unprocessed inbox line kept', words: it.text, reply: '' })),
    ...malformed.map(m => ({ text: 'malformed inbox line kept', words: clipText(m.line, 200), reply: '' })),
    ...unprocessedFlags.map(f => ({ text: 'unprocessed flagged line; cursor not advanced', words: f.words, reply: byN.get(f.n)?.before ?? '' })),
    ...unprocessedScan.map(u => ({
      text: u.code === 'oversized_singleton' ? `oversized_singleton: ${u.reason}; cursor not advanced` : 'unprocessed scan line; cursor not advanced',
      words: clipText(byN.get(u.n)?.msg ?? u.words ?? '', 200),
      reply: byN.get(u.n)?.before ?? '',
    })),
    ...unprocessedSort.filter(u => u.code === 'oversized_singleton').map(u => ({
      text: `oversized_singleton: ${u.reason}; cursor not advanced`,
      words: clipText(u.words ?? '', 200),
      reply: byN.get(Number(u.id))?.before ?? '',
    })),
  ];
  const unsure = [...applied.unsure, ...warnings];
  const messagesBySourceId = new Map<string, LearnMessage>(messages.map(m => [eventSourceId(m), m]));
  const unprocessedSortById = new Map<string, SortUnprocessed>(unprocessedSort.map(u => [String(u.id), u]));
  const resolvedLinkedIdx = new Set<number>();
  const keptLinkedInbox: LinkedInboxItem[] = [];
  let linkedRemoved = 0;
  for (const it of linkedInboxItems) {
    const outcome = linkedItemOutcome(it, messagesBySourceId, flaggedNs, unprocessedScanNs, unprocessedSortById, processedIds);
    if (!outcome.resolved) {
      keptLinkedInbox.push(it);
      continue;
    }
    if (typeof it.idx === 'number') resolvedLinkedIdx.add(it.idx);
    const linked = messagesBySourceId.get(it.linkedSourceId);
    if (linked && !flaggedNs.has(linked.n) && !unprocessedScanNs.has(linked.n)) linkedRemoved++;
  }
  const buildRepeats = (incidentRecorded?: boolean[]): ReportRepeat[] => applied.repeats.map(r => ({
    rule: r.rule, file: r.file, words: r.words,
    counted: Boolean(incidentRecorded && r.incidentIndex !== null && incidentRecorded[r.incidentIndex] === true),
  }));
  const counts: ReportCounts = {
    messagesRead: messages.length,
    skippedByScan: messages.length - flags.length - unprocessedScan.length,
    sentToSort: flags.length,
    inboxLines: inboxItems.length + linkedInboxItems.length + malformed.length,
    linkedRemoved,
  };
  const mutatedFiles = [...files.values()].filter(e => e.text !== e.before);
  const writtenFiles: LearnFile[] = proposeOnly ? [] : mutatedFiles;
  const diff = (dry ? mutatedFiles : writtenFiles).map(e => `--- ${e.label}\n${diffLines(e.before, e.text)}`).join('');
  const reportInputs = {
    name, untilMs, files, changes: applied.changes, meProposals: applied.meProposals, unsureBy: applied.unsureBy,
    facts: applied.facts, issues: pendingIssues, dropped: applied.dropped, counts, proposeOnly,
  };
  const report = buildReport({ ...reportInputs, unsure, repeats: buildRepeats() });
  const result: LearnResult = {
    group: name, report,
    renderReport: (u: ReportUnsure[], incidentRecorded?: boolean[]) => buildReport({ ...reportInputs, unsure: u, repeats: buildRepeats(incidentRecorded) }),
    diff, cost, tokens, hasCost,
    changed: dry ? [] : writtenFiles.map(e => e.label),
    meProposals: applied.meProposals,
    unsure,
    issues: pendingIssues,
    handoffs,
    acceptedMsgKeys,
    createdRefs: [],
    updatedRefs: [],
    previouslyCommitted: [],
  };
  const processedRaw = snapshotRaw.filter((_, idx) => {
    if (resolvedLinkedIdx.has(idx)) return true;
    const it = inboxItems.find(i => i.idx === idx);
    return !!it && processedIds.has(it.id) && !unprocessedSortIds.has(it.id);
  });
  const allInputProcessed = keptInbox.length === 0 && keptLinkedInbox.length === 0 && unprocessedFlags.length === 0 && unprocessedScan.length === 0 && unprocessedSort.length === 0;
  const incompleteReasons: string[] = [];
  if (unprocessedScan.length) incompleteReasons.push(`${unprocessedScan.length} unprocessed scan event(s)`);
  if (unprocessedSort.length) incompleteReasons.push(`${unprocessedSort.length} unprocessed sort event(s)`);
  if (unprocessedFlags.length) incompleteReasons.push(`${unprocessedFlags.length} unprocessed flagged event(s)`);
  if (keptInbox.length) incompleteReasons.push(`${keptInbox.length} retained inbox item(s)`);
  if (keptLinkedInbox.length) incompleteReasons.push(`${keptLinkedInbox.length} retained linked inbox item(s)`);
  result.incomplete = !allInputProcessed;
  result.incompleteReasons = incompleteReasons;
  result.hadInput = messages.length > 0 || inboxItems.length > 0 || linkedInboxItems.length > 0;
  return { result, writtenFiles, processedRaw, nextSeen, allInputProcessed };
}

function classifyIncidents({ name, allProposals, at, plannedIncidents }: {
  name: string;
  allProposals: ReturnType<typeof listAllProposals>;
  at: string;
  plannedIncidents: ApplyResult['plannedIncidents'];
}): IncidentOutcome[] {
  return plannedIncidents.map(inc => {
    const history = resolveDecisionHistory(allProposals, {
      target: inc.target,
      text: inc.text,
      incidentAt: inc.eventAt,
    });
    return classifyCorrectionIncident({
      lessonKey: inc.lessonKey,
      group: name,
      target: inc.target,
      sourceId: inc.sourceId,
      evidenceRef: inc.evidenceRef,
      eventAt: inc.eventAt,
      kind: inc.kind,
      cause: inc.cause,
      history,
      recordedAt: at,
    });
  });
}

function commitGroupRun({ name, bank, files, casesBefore, writtenFiles, incidentOutcomes, proposals, day, processedRaw, shouldAdvance, at, prevCursor, resolvedSince, cost, tokens, flags, inboxItems, runNumber, prevRuns, pendingIssues, nextSeen, result, writeReport }: {
  name: string;
  bank: string;
  files: Map<string, LearnFile>;
  casesBefore: string;
  writtenFiles: LearnFile[];
  incidentOutcomes: IncidentOutcome[];
  proposals: ApplyResult['proposalItems'];
  day: string;
  processedRaw: string[];
  shouldAdvance: boolean;
  at: string;
  prevCursor: Cursor | null;
  resolvedSince: number;
  cost: number;
  tokens: Tokens | null;
  flags: ScanFlag[];
  inboxItems: InboxWithRefs[];
  runNumber: number;
  prevRuns: number;
  pendingIssues: PendingIssue[];
  nextSeen: string[];
  result: LearnResult;
  writeReport?: WriteReportFn;
}): CommitResult {
  return withGroupWriteLock(name, bank, () => {
    snapshotInboxRaw(name, bank);
    for (const e of files.values()) {
      const current = existsSync(e.path) ? readFileSync(e.path, 'utf8') : '';
      if (current !== e.before) return { error: 'file changed during the run; retry' };
    }
    const casesNow = existsSync(casesPath(name, bank)) ? readFileSync(casesPath(name, bank), 'utf8') : '';
    if (casesNow !== casesBefore) return { error: 'file changed during the run; retry' };
    writeReport?.(result);
    for (const e of writtenFiles) writeAtomic(e.path, e.text);
    const incidentRecorded = incidentOutcomes.map(() => false);
    for (let i = 0; i < incidentOutcomes.length; i++) {
      const outcome = incidentOutcomes[i];
      if (outcome.eligible) {
        const rec = recordCorrectionIncident(bank, outcome.record);
        incidentRecorded[i] = rec.recorded === true;
      }
    }
    let created: Array<{ day: string; number: number }> = [];
    let updated: Array<{ day: string; number: number }> = [];
    if (proposals.length) {
      const rec = recordProposalsWithRefs(day, proposals, { bank, now: at });
      created = rec.created;
      updated = rec.updated;
    }
    if (processedRaw.length) clearProcessedInbox(name, processedRaw, bank);
    const nextRuns = shouldAdvance && (flags.length || inboxItems.length) ? runNumber : prevRuns;
    const nextLastRunAt = shouldAdvance ? at : new Date(prevCursor ? prevCursor.lastRunAtMs : resolvedSince).toISOString();
    writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost, ...(tokens ? { tokens } : {}), runs: nextRuns, pending: pendingIssues, seen: nextSeen });
    return { created, updated, incidentRecorded };
  });
}

function recordEvidenceForMessages(bank: string, name: string, messages: LearnMessage[], dry: boolean): Map<string, string> {
  const evidenceRefs = new Map<string, string>();
  for (const m of messages) {
    const sid = eventSourceId(m);
    const ev = buildOwnerEvent({
      source: m.cli,
      sourceEventId: m.sourceEventId ?? messageFingerprint(m),
      batchId: String(m.n),
      provenance: m.provenance ?? 'owner',
      provenanceReason: m.provenanceReason ?? 'transcript_user',
      at: m.at ?? null,
      session: m.session ?? m.sid ?? null,
      repo: m.cwd ?? null,
      groups: [name],
      hasReply: Boolean(m.before),
    });
    const ref = dry
      ? evRefFor(sid)
      : storeEvidence(bank, sid, {
        msg: m.msg,
        before: m.before,
        repo: m.cwd ?? null,
        session: m.session ?? m.sid ?? null,
        at: m.at ?? null,
        sourceEventId: ev.sourceEventId,
        meta: { cli: m.cli, provenance: ev.provenance, provenanceReason: ev.provenanceReason },
      });
    evidenceRefs.set(sid, ref);
  }
  return evidenceRefs;
}

const inboxSourceId = (name: string, it: InboxItem): string => {
  if ('sourceId' in it && typeof it.sourceId === 'string' && it.sourceId) return it.sourceId;
  const stableId = it.sourceEventId
    ? String(it.sourceEventId)
    : `hash:${createHash('sha256').update(`${it.at ?? ''}\0${it.text ?? ''}`).digest('hex').slice(0, 16)}`;
  return `inbox:${it.session ?? name}:${stableId}`;
};

function recordEvidenceForInbox(bank: string, name: string, inboxItems: InboxItem[], dry: boolean): InboxWithRefs[] {
  return inboxItems.map(it => {
    const sid = inboxSourceId(name, it);
    const ref = dry
      ? evRefFor(sid)
      : storeEvidence(bank, sid, {
        msg: String(it.text ?? ''),
        before: '',
        repo: name,
        session: it.session ?? null,
        at: it.at ?? null,
        sourceEventId: it.sourceEventId ?? null,
        meta: { cli: 'inbox', provenance: 'owner', provenanceReason: 'inbox_entry' },
      });
    return { ...it, sourceId: sid, evidenceRef: ref };
  });
}

function isDecisionRelevantToGroup(p: PriorDecision | null | undefined, name: string): boolean {
  const prefix = `groups/${name}/`;
  if (!Array.isArray(p?.targets)) return false;
  return p.targets.some(t => {
    const target = isRecord(t) ? t : {};
    return target.group === name || target.target === 'me.md' || String(target.target ?? '').startsWith(prefix);
  });
}

function recordGroupEventStates({ bank, name, at, messages, evidenceRefs, flags, unprocessedScan, unprocessedSort = [], processedIds, linkedInboxItems, checkedCorrectionIds = [] }: {
  bank: string;
  name: string;
  at: string;
  messages: LearnMessage[];
  evidenceRefs: Map<string, string>;
  flags: ScanFlag[];
  unprocessedScan: ScanUnprocessed[];
  unprocessedSort?: SortUnprocessed[];
  processedIds: Set<string>;
  linkedInboxItems: LinkedInboxItem[];
  checkedCorrectionIds?: string[];
}): void {
  const flaggedNs = new Set(flags.map(f => f.n));
  const unprocessedScanNs = new Set(unprocessedScan.map(u => u.n));
  const unprocessedSortById = new Map<string, SortUnprocessed>(unprocessedSort.map(u => [String(u.id), u]));
  const checkedIds = new Set(checkedCorrectionIds);
  for (const m of messages) {
    const sid = eventSourceId(m);
    const evidenceRef = evidenceRefs.get(sid) ?? evRefFor(sid);
    let state: 'pending' | 'scanned' | 'applied' | 'failed' | 'skipped' = 'scanned';
    let errorCode: string | undefined;
    if (unprocessedScanNs.has(m.n)) { state = 'failed'; errorCode = 'scan_unprocessed'; }
    else {
      const sortItem = unprocessedSortById.get(String(m.n));
      if (sortItem) { state = 'failed'; errorCode = sortItem.code || 'sort_unprocessed'; }
      else if (flaggedNs.has(m.n) && !processedIds.has(String(m.n))) { state = 'failed'; errorCode = 'flag_unprocessed'; }
      else if (flaggedNs.has(m.n)) { state = 'applied'; }
    }
    const repeatChecked = checkedIds.has(String(m.n));
    const eventAt = typeof m.at === 'string' && m.at ? m.at : (typeof m.d === 'string' && m.d ? m.d : undefined);
    updateEventGroupState(bank, sid, {
      evidenceRef, group: name, state, at,
      ...(repeatChecked ? { repeatChecked: true, ...(eventAt ? { eventAt } : {}) } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }
  const messagesBySourceId = new Map<string, LearnMessage>(messages.map(m => [eventSourceId(m), m]));
  for (const it of linkedInboxItems) {
    if (!it.sourceEventId) continue;
    const sid = `inbox:${it.session ?? 'unknown'}:${it.sourceEventId}`;
    const outcome = linkedItemOutcome(it, messagesBySourceId, flaggedNs, unprocessedScanNs, unprocessedSortById, processedIds);
    updateEventGroupState(bank, sid, {
      evidenceRef: evRefFor(sid),
      group: name,
      state: outcome.resolved ? 'skipped' : 'failed',
      at,
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    });
  }
}

function markGroupEventsFailed(bank: string, name: string, at: string, messages: LearnMessage[], evidenceRefs: Map<string, string>, errorCode: string): void {
  for (const m of messages) {
    const sid = eventSourceId(m);
    const evidenceRef = evidenceRefs.get(sid) ?? evRefFor(sid);
    try { updateEventGroupState(bank, sid, { evidenceRef, group: name, state: 'failed', at, errorCode }); }
    catch (e) { console.error(`bank: group learn: ${name}: event state ${evidenceRef}: ${(e as Error).message}`); }
  }
}

export async function learnGroup({ name, bank = bankDir(), dry = false, nowMs = Date.now(), sinceMs, ask = askModel, reader = readOwnerMessages, writeReport, otherGroups = [], promptsDir = DEFAULT_PROMPTS_DIR, sharedScanCache = null }: {
  name: string;
  bank?: string;
  dry?: boolean;
  nowMs?: number;
  sinceMs?: number;
  ask?: AskFn;
  reader?: ReaderFn;
  writeReport?: WriteReportFn;
  otherGroups?: string[];
  promptsDir?: string;
  sharedScanCache?: SharedScanCache | null;
}): Promise<LearnResult> {
  let cost = 0;
  let tokens: Tokens | null = null;
  let hasCost = false;
  let pendingIssues: PendingIssue[] = [];
  let loadedMessages: LearnMessage[] = [];
  let evidenceRefs = new Map<string, string>();
  let previouslyCommitted: ProposalRef[] = [];
  const ctx = prepareLearnContext({ name, bank, nowMs, sinceMs });
  const prompts = loadLearnPrompts(promptsDir);
  const scanSpec = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model');
  const sortSpec = parseModelSpec(cfg('group_memory.learn_sort_model'), 'group_memory.learn_sort_model');
  try {
    const inputs = loadGroupInputs({
      name, bank, group: ctx.group, reader,
      resolvedSince: ctx.resolvedSince, untilMs: ctx.untilMs,
      prevPending: ctx.prevPending, prevSeenSet: ctx.prevSeenSet,
      resolvedSinceIso: ctx.resolvedSinceIso,
    });
    pendingIssues = inputs.pendingIssues;
    loadedMessages = inputs.messages;
    const allProposals = listAllProposals({ bank });
    const priorDecisions = allProposals.filter(p => isDecisionRelevantToGroup(p, name));
    previouslyCommitted = priorDecisions
      .filter(p => p.decision?.status === 'waiting')
      .map(p => ({ day: p.day, number: p.number }));
    if (!inputs.messages.length && !inputs.inboxItems.length && !inputs.linkedInboxItems.length) {
      return runNoInputOutcome({
        name, bank, dry, untilMs: ctx.untilMs, at: ctx.at,
        advanceLastRunAt: ctx.advanceLastRunAt, prevCursor: ctx.prevCursor,
        prevRuns: ctx.prevRuns, prevSeen: ctx.prevSeen,
        files: inputs.files, malformed: inputs.malformed, pendingIssues, previouslyCommitted, writeReport,
      });
    }
    evidenceRefs = recordEvidenceForMessages(bank, name, inputs.messages, dry);
    const inboxWithRefs = recordEvidenceForInbox(bank, name, inputs.inboxItems, dry);
    const messagesWithRefs = inputs.messages.map(m => {
      const sid = eventSourceId(m);
      return { ...m, sourceId: sid, evidenceRef: evidenceRefs.get(sid) ?? evRefFor(sid) };
    });
    const casesBefore = existsSync(casesPath(name, bank)) ? readFileSync(casesPath(name, bank), 'utf8') : '';
    const model = await runModelPasses({
      name, bank, group: ctx.group,
      messages: messagesWithRefs, inboxItems: inboxWithRefs,
      files: inputs.files, ask, otherGroups, priorDecisions, prompts, scanSpec, sortSpec,
      sharedScanCache,
    });
    cost = model.cost;
    tokens = model.tokens;
    hasCost = model.hasCost;
    const applied = applyPoints({
      points: model.points, events: model.events,
      messages: messagesWithRefs, inboxItems: inboxWithRefs,
      files: inputs.files, cases: model.cases,
      name, bank, otherGroups, priorDecisions, clipReply,
    });
    const incidentOutcomes = classifyIncidents({
      name, allProposals, at: ctx.at, plannedIncidents: applied.plannedIncidents,
    });
    const summary = summarizeRun({
      name, untilMs: ctx.untilMs, dry, proposeOnly: ctx.proposeOnly,
      files: inputs.files, messages: messagesWithRefs, flags: model.flags,
      unprocessedScan: model.unprocessedScan,
      unprocessedSort: model.unprocessedSort,
      inboxItems: inboxWithRefs, linkedInboxItems: inputs.linkedInboxItems, malformed: inputs.malformed,
      snapshotRaw: inputs.snapshotRaw, applied, pendingIssues,
      prevSeen: ctx.prevSeen, cost, tokens, hasCost,
    });
    summary.result.previouslyCommitted = previouslyCommitted;
    if (dry) return summary.result;
    const shouldAdvance = summary.allInputProcessed && ctx.advanceLastRunAt;
    const proposals = applied.proposalItems;
    const day = today(new Date(ctx.untilMs));
    const commit = commitGroupRun({
      name, bank, files: inputs.files, casesBefore,
      writtenFiles: summary.writtenFiles, incidentOutcomes,
      proposals, day,
      processedRaw: summary.processedRaw, shouldAdvance, at: ctx.at,
      prevCursor: ctx.prevCursor, resolvedSince: ctx.resolvedSince, cost, tokens,
      flags: model.flags, inboxItems: inboxWithRefs,
      runNumber: ctx.runNumber, prevRuns: ctx.prevRuns,
      pendingIssues, nextSeen: summary.nextSeen, result: summary.result, writeReport,
    });
    if ('error' in commit) {
      markGroupEventsFailed(bank, name, ctx.at, messagesWithRefs, evidenceRefs, 'commit_failed');
      console.error(`bank: group learn: ${name}: ${commit.error}`);
      return {
        group: name, report: '', diff: '', cost, tokens, hasCost, changed: [], meProposals: [], unsure: [],
        issues: pendingIssues, handoffs: [], acceptedMsgKeys: [],
        createdRefs: [], updatedRefs: [], previouslyCommitted, error: commit.error,
      };
    }
    recordGroupEventStates({
      bank, name, at: ctx.at, messages: messagesWithRefs, evidenceRefs,
      flags: model.flags, unprocessedScan: model.unprocessedScan,
      unprocessedSort: model.unprocessedSort,
      processedIds: applied.processedIds, linkedInboxItems: inputs.linkedInboxItems,
      checkedCorrectionIds: model.checkedCorrectionIds,
    });
    summary.result.incidentRecorded = commit.incidentRecorded;
    if (summary.result.renderReport) {
      summary.result.report = summary.result.renderReport(summary.result.unsure, commit.incidentRecorded);
    }
    summary.result.createdRefs = commit.created ?? [];
    summary.result.updatedRefs = commit.updated ?? [];
    if (proposals.length) summary.result.proposalDay = day;
    pruneMessageCopies(bank, ctx.untilMs);
    return summary.result;
  } catch (e) {
    if (!dry) markGroupEventsFailed(bank, name, ctx.at, loadedMessages, evidenceRefs, 'run_failed');
    console.error(`bank: group learn: ${name}: ${(e as Error).message}`);
    return {
      group: name, report: '', diff: '', cost, tokens, hasCost, changed: [], meProposals: [], unsure: [],
      issues: pendingIssues, handoffs: [], acceptedMsgKeys: [],
      createdRefs: [], updatedRefs: [], previouslyCommitted, error: (e as Error).message,
    };
  }
}

function parseSince(value: string, nowMs: number): number | null {
  let m = /^(\d+)d$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 86400000;
  m = /^(\d+)h$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 3600000;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

type ParsedLearnArgs = { error: string } | { group: string; dry: boolean; since?: string; nowMs?: number };

function parseLearnArgs(args: string[]): ParsedLearnArgs {
  const o: { group: string; dry: boolean; since?: string; nowMs?: number } = { group: '', dry: false, since: undefined, nowMs: undefined };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry') o.dry = true;
    else if (a === '--group') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --group needs a name' };
      o.group = args[++i];
    } else if (a === '--since') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --since needs a value' };
      o.since = args[++i];
    } else if (a === '--now') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --now needs an ISO time' };
      const t = Date.parse(args[++i]);
      if (!Number.isFinite(t)) return { error: 'bank: group learn: invalid --now' };
      o.nowMs = t;
    } else return { error: `bank: group learn: unknown argument ${a}` };
  }
  return o;
}

function sharedBotsMap(bank: string, listedNames: string[]): Map<string, string[]> {
  const listed = new Set(listedNames);
  const byBot = new Map<string, Set<string>>();
  let groups: GroupConfig[] = [];
  try { groups = readGroups(bank).filter(g => listed.has(g.name)); }
  catch { return new Map(); }
  for (const g of groups) {
    for (const b of g.bots) {
      const key = realOrSelf(resolve(b));
      const set = byBot.get(key) || new Set<string>();
      set.add(g.name);
      byBot.set(key, set);
    }
  }
  const peers = new Map<string, Set<string>>();
  for (const name of listedNames) peers.set(name, new Set<string>());
  for (const set of byBot.values()) {
    if (set.size < 2) continue;
    for (const a of set) {
      for (const b of set) {
        if (a !== b) peers.get(a)?.add(b);
      }
    }
  }
  const out = new Map<string, string[]>();
  for (const [name, set] of peers) out.set(name, [...set].sort());
  return out;
}

function resolveLearnRun(args: string[], bank: string): LearnRunResolution {
  const opts = parseLearnArgs(args);
  if ('error' in opts) { console.error(usageError('group', `${opts.error}\n${LEARN_USAGE}`)); return { errorCode: 2 }; }
  const nowMs = opts.nowMs ?? Date.now();
  let sinceMs;
  if (opts.since !== undefined) {
    const parsed = parseSince(opts.since, nowMs);
    if (parsed === null) { console.error(usageError('group', `bank: group learn: invalid --since ${opts.since}\n${LEARN_USAGE}`)); return { errorCode: 2 }; }
    sinceMs = parsed;
  }
  const listed = groupNames(bank);
  if (listed.error) {
    console.error(`bank: group learn: ${listed.error}`);
    return { errorCode: 1 };
  }
  const listedNames = listed.names;
  const peersByGroup = sharedBotsMap(bank, listedNames);
  const names = [...listedNames];
  if (opts.group) {
    if (!listedNames.includes(opts.group)) { console.error(usageError('group', `bank: group learn: unknown group ${opts.group}`)); return { errorCode: 2 }; }
    names.length = 0;
    names.push(opts.group);
  }
  return { dry: opts.dry, nowMs, sinceMs, names, peersByGroup };
}

function formatUsage(res: LearnResult): string {
  const lines: string[] = [];
  if (res.hasCost || !res.tokens) lines.push(`Cost: $${res.cost.toFixed(4)}\n`);
  if (res.tokens) {
    const t = res.tokens;
    lines.push(`Tokens: ${t.input} in, ${t.output} out, ${t.thinking} thinking, ${t.cacheRead} cache read, ${t.total} total\n`);
  }
  return lines.join('');
}

function reportSnapshotPath(bank: string, date: string, runId: string, group: string): string {
  const safeGroup = group.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(cacheRoot(bank), 'group-learn', 'reports', `${date}-${runId}-${safeGroup}.md`);
}

function saveReportSnapshot(bank: string, date: string, runId: string, group: string, content: string): string {
  initCacheDir(bank);
  const target = reportSnapshotPath(bank, date, runId, group);
  const dir = join(cacheRoot(bank), 'group-learn', 'reports');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeAtomic(target, content, { mode: 0o600 });
  return target;
}

function formatReportOutput(res: LearnResult): string {
  return `${res.report.endsWith('\n') ? res.report : `${res.report}\n`}${formatUsage(res)}`;
}

async function runOneGroup({ name, bank, dry, nowMs, sinceMs, ask, reader, otherGroups, promptsDir, sharedScanCache, reportDate, runId }: {
  name: string;
  bank: string;
  dry: boolean;
  nowMs: number;
  sinceMs?: number;
  ask?: AskFn;
  reader?: ReaderFn;
  otherGroups: string[];
  promptsDir?: string;
  sharedScanCache: SharedScanCache | null;
  reportDate: string;
  runId: string;
}): Promise<{ step: RunOneGroupStep; output: OutputPart[]; snapshotPath?: string }> {
  const output: OutputPart[] = [`# Group ${name}\n`];
  let snapshotPath: string | undefined;
  const writeReport = dry ? undefined : (res: LearnResult) => {
    snapshotPath = saveReportSnapshot(bank, reportDate, runId, name, `# Group ${name}\n${formatReportOutput(res)}`);
    output.push(() => formatReportOutput(res));
  };
  let res: LearnResult;
  try {
    res = await learnGroup({ name, bank, dry, nowMs, sinceMs, ask, ...(reader ? { reader } : {}), writeReport, otherGroups, ...(promptsDir ? { promptsDir } : {}), sharedScanCache });
  } catch (e) {
    const msg = (e as Error).message;
    console.error(`bank: group learn: ${name}: ${msg}`);
    return { step: { errorCode: 1, error: msg }, output: [...output, `${name}: error: ${msg}\n`] };
  }
  if (res.error) {
    return { step: { errorCode: 1, error: res.error, previouslyCommitted: res.previouslyCommitted ?? [] }, output: [...output, `${name}: error: ${res.error}\n`] };
  }
  if (snapshotPath) {
    snapshotPath = saveReportSnapshot(bank, reportDate, runId, name, `# Group ${name}\n${formatReportOutput(res)}`);
  }
  if (dry) {
    output.push(() => {
      const diff = !res.diff || res.diff.endsWith('\n') ? res.diff : `${res.diff}\n`;
      return `${diff}${formatReportOutput(res)}`;
    });
  }
  if (res.incomplete) {
    return { step: { errorCode: 1, error: (res.incompleteReasons ?? []).join('; ') || 'incomplete run', result: res }, output, snapshotPath };
  }
  return { step: { result: res }, output, snapshotPath };
}

function addHandoffWarnings(results: LearnResult[]): Set<string> {
  const affected = new Set<string>();
  const byKey = new Map<string, { words: string; reply: string; handoffs: Set<string>; accepted: Set<string> }>();
  for (const res of results) {
    for (const h of res.handoffs ?? []) {
      if (!h.msgKey) continue;
      const entry = byKey.get(h.msgKey) || { words: h.words, reply: h.reply, handoffs: new Set(), accepted: new Set() };
      entry.words = h.words;
      entry.reply = h.reply;
      entry.handoffs.add(res.group);
      byKey.set(h.msgKey, entry);
    }
    for (const key of res.acceptedMsgKeys ?? []) {
      const entry = byKey.get(key) || { words: '', reply: '', handoffs: new Set(), accepted: new Set() };
      entry.accepted.add(res.group);
      byKey.set(key, entry);
    }
  }
  for (const entry of byKey.values()) {
    if (entry.handoffs.size === 0 || entry.accepted.size > 0) continue;
    const text = `handed off by ${[...entry.handoffs].sort().join(', ')} and accepted by no group`;
    for (const res of results) {
      if (!entry.handoffs.has(res.group)) continue;
      res.unsure.push({ text, words: entry.words, reply: entry.reply });
      if (res.renderReport) res.report = res.renderReport(res.unsure, res.incidentRecorded);
      affected.add(res.group);
    }
  }
  return affected;
}

export async function runLearn(args: string[] = [], { bank = bankDir(), ask, reader, out = s => writeFileSync(1, s), promptsDir }: { bank?: string; ask?: AskFn; reader?: ReaderFn; out?: (s: string) => void; promptsDir?: string } = {}) {
  const resolved = resolveLearnRun(args, bank);
  if ('errorCode' in resolved) return resolved.errorCode;
  const startedAt = new Date(resolved.nowMs).toISOString();
  const reportDate = today(new Date(resolved.nowMs));
  const runId = randomUUID().replaceAll('-', '').slice(0, 12);
  const tryOut = (s: string) => {
    try { out(s); return true; }
    catch (e) { console.error(`bank: group learn: output failed: ${(e as Error).message}`); return false; }
  };
  const flush = (parts: OutputPart[]): boolean => {
    for (const part of parts) {
      if (!tryOut(typeof part === 'string' ? part : part())) return false;
    }
    return true;
  };
  let code = 0;
  const results: LearnResult[] = [];
  const receiptGroups: Array<Record<string, unknown>> = [];
  const sharedScanCache: SharedScanCache = new Map();
  const outputParts: OutputPart[] = [];
  const savedSnapshots = new Map<string, string>();
  for (const name of resolved.names) {
    const { step, output, snapshotPath } = await runOneGroup({
      name, bank, dry: resolved.dry, nowMs: resolved.nowMs, sinceMs: resolved.sinceMs,
      ask, reader, otherGroups: resolved.peersByGroup.get(name) ?? [], promptsDir, sharedScanCache,
      reportDate, runId,
    });
    if (snapshotPath) savedSnapshots.set(name, snapshotPath);
    outputParts.push(...output);
    if ('errorCode' in step) {
      code = step.errorCode;
      if (step.result) {
        const r = step.result;
        results.push(r);
        receiptGroups.push({
          group: name,
          status: 'partial',
          created: r.createdRefs ?? [],
          updated: r.updatedRefs ?? [],
          previouslyCommitted: r.previouslyCommitted ?? [],
          errors: r.incompleteReasons ?? [step.error || 'incomplete run'],
        });
      } else {
        receiptGroups.push({
          group: name,
          status: 'error',
          created: [],
          updated: [],
          previouslyCommitted: step.previouslyCommitted ?? [],
          errors: [step.error || 'group learn failed'],
        });
      }
      continue;
    }
    const r = step.result;
    results.push(r);
    const created = r.createdRefs ?? [];
    const updated = r.updatedRefs ?? [];
    const isEmpty = !r.hadInput && created.length === 0 && updated.length === 0;
    receiptGroups.push({
      group: name,
      status: isEmpty ? 'empty' : 'ok',
      created,
      updated,
      previouslyCommitted: r.previouslyCommitted ?? [],
      errors: [],
    });
  }
  const handoffAffected = addHandoffWarnings(results);
  if (!resolved.dry) {
    for (const r of results) {
      if (handoffAffected.has(r.group) && savedSnapshots.has(r.group)) {
        saveReportSnapshot(bank, reportDate, runId, r.group, `# Group ${r.group}\n${formatReportOutput(r)}`);
      }
    }
  }
  if (!flush(outputParts)) {
    if (savedSnapshots.size) {
      console.error(`bank: group learn: saved report snapshots: ${[...savedSnapshots.values()].join(', ')}`);
    }
    return 1;
  }
  if (!resolved.dry) {
    const proposalDays = new Set<string>(results.map(r => r.proposalDay).filter((d): d is string => typeof d === 'string' && d !== ''));
    for (const day of proposalDays) orderDayProposals(day, { bank });
    const receiptFile = writeReceipt({
      version: LEARN_RECEIPT_VERSION,
      date: reportDate,
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: code === 0,
      groups: receiptGroups,
    }, bank);
    if (!tryOut(`Receipt: ${receiptFile}\n`)) return 1;
  }
  return code;
}
