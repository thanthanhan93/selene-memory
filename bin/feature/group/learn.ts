// Group learn: reads owner messages and inbox items, asks the model and writes proposals and reports.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BANK } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, writeAtomic } from '../../infra/fs.ts';
import { today } from '../../infra/time.ts';
import { usageError } from '../../infra/help.ts';
import {
  readGroups, readCases, casesPath,
  snapshotInboxRaw, snapshotInboxItems, clearProcessedInbox,
  withGroupWriteLock, missingGroupError, groupNames,
} from '../../entity/group-memory.ts';
import {
  readCursor, writeCursor, dedupeIssues, attachPendingSince,
  mergeSeen, messageFingerprint,
} from '../../entity/learn-cursor.ts';
import { readOwnerMessages } from '../../entity/owner-messages.ts';
import { buildOwnerEvent, evRefFor, storeEvidence, updateEventGroupState } from '../../entity/owner-events.ts';
import { listAllProposals, recordProposalsWithRefs, orderDayProposals, resolveDecisionHistory } from '../../entity/learn-proposals.ts';
import { classifyCorrectionIncident, recordCorrectionIncident } from '../../entity/learn-incidents.ts';
import { LEARN_RECEIPT_VERSION, writeReceipt } from '../../entity/learn-receipt.ts';
import {
  DEFAULT_PROMPTS_DIR, loadLearnPrompts, askModel, parseModelSpec, addTokens,
  buildInGroup, scanMessages, sortDirectives, clipText, oneLine,
} from './learn-model.ts';
import { loadFiles, applyPoints } from './learn-apply.ts';

const LEARN_USAGE = 'usage: bank group learn [--group <name>] [--dry] [--since <iso|Nd|Nh>] [--now <iso>]';
const firstRunSinceMs = nowMs => nowMs - cfg('group_memory.first_run_window_ms');

function diffLines(before, after) {
  const toLines = t => (t === '' ? [] : String(t).replace(/\n$/, '').split('\n'));
  const a = toLines(before), b = toLines(after);
  const bCount = new Map();
  for (const l of b) bCount.set(l, (bCount.get(l) || 0) + 1);
  const removed = [];
  for (const l of a) {
    const c = bCount.get(l) || 0;
    if (c > 0) bCount.set(l, c - 1);
    else removed.push(l);
  }
  const aCount = new Map();
  for (const l of a) aCount.set(l, (aCount.get(l) || 0) + 1);
  const added = [];
  for (const l of b) {
    const c = aCount.get(l) || 0;
    if (c > 0) aCount.set(l, c - 1);
    else added.push(l);
  }
  return [...removed.map(l => `- ${l}\n`), ...added.map(l => `+ ${l}\n`)].join('');
}

const clipReply = reply => oneLine(reply).slice(-cfg('group_memory.report_reply_max_chars'));

function replyLine(reply) {
  const tail = clipReply(reply);
  return `agent reply: ${tail ? JSON.stringify(tail) : 'none'}`;
}

function buildReport({ name, untilMs, files, changes, meProposals, unsure, unsureBy, facts = [], issues = [], proposeOnly = false }) {
  if (!changes.length && !meProposals.length && !unsure.length && !facts.length && !issues.length) return `${name}: Nothing changed.`;
  const lines = [`# Learning report ${name} ${today(new Date(untilMs))}`];
  for (const ch of changes) {
    lines.push(proposeOnly ? `- ${ch.file} (proposed, not applied)` : `- ${ch.file}`);
    lines.push(`  - before: ${oneLine(ch.before || '(none)')}`);
    lines.push(`    after: ${oneLine(ch.after || '(none)')}`);
    lines.push(`    ${replyLine(ch.reply)}`);
    lines.push(`    owner words: "${oneLine(ch.words)}"`);
    lines.push(`    unsure: ${unsureBy.has(ch.id) ? oneLine(unsureBy.get(ch.id)) : 'none'}`);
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
  const finalGuide = files.get('guide').text;
  const max = cfg('group_memory.guide_max_chars');
  if (finalGuide.length > max) lines.push(`- note: guide.md is ${finalGuide.length} characters (over ${max})`);
  return lines.join('\n');
}

function prepareLearnContext({ name, bank, nowMs, sinceMs }) {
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

const eventSourceId = m => (typeof m.sourceId === 'string' && m.sourceId)
  ? m.sourceId
  : `${m.cli}:${m.session ?? m.sid ?? 'unknown'}:${m.sourceEventId ?? messageFingerprint(m)}`;

function findSourceLinkMatch(link, messages) {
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

function linkedItemOutcome(it, messagesBySourceId, flaggedNs, unprocessedScanNs, unprocessedSortById, processedIds) {
  const m = messagesBySourceId.get(it.linkedSourceId);
  if (!m) return { resolved: true, errorCode: undefined };
  if (unprocessedScanNs.has(m.n)) return { resolved: false, errorCode: 'scan_unprocessed' };
  const sortItem = unprocessedSortById.get(String(m.n));
  if (sortItem) return { resolved: false, errorCode: sortItem.code || 'sort_unprocessed' };
  if (flaggedNs.has(m.n) && !processedIds.has(String(m.n))) return { resolved: false, errorCode: 'flag_unprocessed' };
  return { resolved: true, errorCode: undefined };
}

function loadGroupInputs({ name, bank, group, reader, resolvedSince, untilMs, prevPending, prevSeenSet, resolvedSinceIso }) {
  const snapshotRaw = snapshotInboxRaw(name, bank);
  const { items: rawInboxItems, malformed } = snapshotInboxItems(name, snapshotRaw);
  const files = loadFiles(name, bank);
  const inGroup = buildInGroup(group);
  const issues = [];
  const rawMessages = reader({ inGroup, sinceMs: resolvedSince, untilMs: untilMs + 1, retry: prevPending, onIssue: i => issues.push(i) });
  const messages = rawMessages.filter(r => !prevSeenSet.has(messageFingerprint(r)));
  const linkedInboxItems = [];
  const inboxItems = [];
  for (const it of rawInboxItems) {
    const matched = findSourceLinkMatch(it.sourceLink, rawMessages);
    if (matched) linkedInboxItems.push({ ...it, linkedSourceId: eventSourceId(matched) });
    else inboxItems.push(it);
  }
  const pendingIssues = attachPendingSince(dedupeIssues(issues), prevPending, resolvedSinceIso);
  return { snapshotRaw, inboxItems, linkedInboxItems, malformed, files, rawMessages, messages, pendingIssues };
}

function runNoInputOutcome({ name, bank, dry, untilMs, at, advanceLastRunAt, prevCursor, prevRuns, prevSeen, files, malformed, pendingIssues, previouslyCommitted, writeReport }) {
  const unsure = malformed.map(m => ({ text: 'malformed inbox line kept', words: clipText(m.line, 200), reply: '' }));
  const report = buildReport({ name, untilMs, files, changes: [], meProposals: [], unsure, unsureBy: new Map(), issues: pendingIssues });
  const result = {
    group: name, report, diff: '', cost: 0, tokens: null, hasCost: true,
    changed: [], meProposals: [], unsure, issues: pendingIssues, handoffs: [], acceptedMsgKeys: [],
    createdRefs: [], updatedRefs: [], previouslyCommitted,
  };
  if (!dry) {
    writeReport?.(result);
    const nextLastRunAt = advanceLastRunAt ? at : new Date(prevCursor.lastRunAtMs).toISOString();
    writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost: 0, runs: prevRuns, pending: pendingIssues, seen: prevSeen });
  }
  return result;
}

async function runModelPasses({ name, bank, group, messages, inboxItems, files, ask, otherGroups, priorDecisions, prompts, scanSpec, sortSpec, sharedScanCache }) {
  let cost = 0;
  let tokens = null;
  let hasCost = false;
  const flags = [];
  const unprocessedScan = [];
  if (messages.length) {
    const uncached = [];
    for (const m of messages) {
      const sid = eventSourceId(m);
      if (sharedScanCache && sharedScanCache.has(sid)) {
        const hit = sharedScanCache.get(sid);
        if (hit.flag) flags.push({ ...hit.flag, n: m.n });
      } else {
        uncached.push(m);
      }
    }
    if (uncached.length) {
      const scan = await scanMessages({ messages: uncached, group, ask, scanProse: prompts.scan, scanSpec });
      cost += scan.cost;
      tokens = addTokens(tokens, scan.tokens);
      hasCost ||= Boolean(scan.hasCost);
      flags.push(...scan.flags);
      unprocessedScan.push(...(scan.unprocessed ?? []));
      if (sharedScanCache) {
        const flagByN = new Map(scan.flags.map(f => [f.n, f]));
        const unprocNs = new Set((scan.unprocessed ?? []).map(u => u.n));
        for (const m of uncached) {
          if (unprocNs.has(m.n)) continue;
          const sid = eventSourceId(m);
          const f = flagByN.get(m.n);
          sharedScanCache.set(sid, { flag: f ? { words: f.words, lesson: f.lesson } : null });
        }
      }
    }
    flags.sort((a, b) => a.n - b.n);
  }
  const cases = readCases(name, bank);
  let events = [];
  let points = [];
  let unprocessedSort = [];
  if (flags.length || inboxItems.length) {
    const sorted = await sortDirectives({
      name, bank, group, messages, flags, inboxItems, files, cases, ask,
      otherGroups, priorDecisions, sortProse: prompts.sort, sortSpec,
    });
    cost += sorted.cost;
    tokens = addTokens(tokens, sorted.tokens);
    hasCost ||= Boolean(sorted.hasCost);
    events = sorted.events;
    points = sorted.points;
    unprocessedSort = sorted.unprocessed ?? [];
  }
  return { flags, unprocessedScan, unprocessedSort, cases, events, points, cost, tokens, hasCost };
}

function summarizeRun({ name, untilMs, dry, proposeOnly, files, messages, flags, unprocessedScan = [], unprocessedSort = [], inboxItems, linkedInboxItems = [], malformed, snapshotRaw, applied, pendingIssues, prevSeen, cost, tokens, hasCost }: any) {
  const processedIds = applied.processedIds;
  const byN: Map<any, any> = new Map(messages.map(m => [m.n, m]));
  const handoffIds = new Set(applied.handoffs.map(h => h.id));
  const handoffs = applied.handoffs.map(h => {
    const m = /^\d+$/.test(h.id) ? byN.get(Number(h.id)) : undefined;
    return { ...h, msgKey: m ? messageFingerprint(m) : '' };
  });
  const flaggedNs = new Set(flags.map(f => f.n));
  const unprocessedScanNs = new Set(unprocessedScan.map(u => u.n));
  const unprocessedSortIds = new Set(unprocessedSort.map(u => String(u.id)));
  const newlySeen = [];
  const acceptedMsgKeys = [];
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
  const warnings = [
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
  const mutatedFiles = [...files.values()].filter(e => e.text !== e.before);
  const writtenFiles = proposeOnly ? [] : mutatedFiles;
  const diff = (dry ? mutatedFiles : writtenFiles).map(e => `--- ${e.label}\n${diffLines(e.before, e.text)}`).join('');
  const report = buildReport({ name, untilMs, files, changes: applied.changes, meProposals: applied.meProposals, unsure, unsureBy: applied.unsureBy, facts: applied.facts, issues: pendingIssues, proposeOnly });
  const result: Record<string, any> = {
    group: name, report, diff, cost, tokens, hasCost,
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
  const messagesBySourceId = new Map(messages.map(m => [eventSourceId(m), m]));
  const unprocessedSortById = new Map(unprocessedSort.map(u => [String(u.id), u]));
  const resolvedLinkedIdx = new Set();
  const keptLinkedInbox = [];
  for (const it of linkedInboxItems) {
    const outcome = linkedItemOutcome(it, messagesBySourceId, flaggedNs, unprocessedScanNs, unprocessedSortById, processedIds);
    if (outcome.resolved) resolvedLinkedIdx.add(it.idx);
    else keptLinkedInbox.push(it);
  }
  const processedRaw = snapshotRaw.filter((_, idx) => {
    if (resolvedLinkedIdx.has(idx)) return true;
    const it = inboxItems.find(i => i.idx === idx);
    return !!it && processedIds.has(it.id) && !unprocessedSortIds.has(it.id);
  });
  const allInputProcessed = keptInbox.length === 0 && keptLinkedInbox.length === 0 && unprocessedFlags.length === 0 && unprocessedScan.length === 0 && unprocessedSort.length === 0;
  const incompleteReasons = [];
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

function commitGroupRun({ name, bank, files, casesBefore, writtenFiles, plannedIncidents, allProposals, proposals, day, processedRaw, shouldAdvance, at, prevCursor, resolvedSince, cost, tokens, flags, inboxItems, runNumber, prevRuns, pendingIssues, nextSeen, result, writeReport }) {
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
    for (const inc of plannedIncidents) {
      const history = resolveDecisionHistory(allProposals, {
        target: inc.target,
        text: inc.text,
        incidentAt: inc.eventAt,
      });
      const classified = classifyCorrectionIncident({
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
      if (classified.eligible) recordCorrectionIncident(bank, classified.record);
    }
    let created = [];
    let updated = [];
    if (proposals.length) {
      const rec = recordProposalsWithRefs(day, proposals, { bank, now: at });
      created = rec.created;
      updated = rec.updated;
    }
    if (processedRaw.length) clearProcessedInbox(name, processedRaw, bank);
    const nextRuns = shouldAdvance && (flags.length || inboxItems.length) ? runNumber : prevRuns;
    const nextLastRunAt = shouldAdvance ? at : new Date(prevCursor ? prevCursor.lastRunAtMs : resolvedSince).toISOString();
    writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost, ...(tokens ? { tokens } : {}), runs: nextRuns, pending: pendingIssues, seen: nextSeen });
    return { created, updated };
  });
}

function recordEvidenceForMessages(bank, name, messages, dry) {
  const evidenceRefs = new Map();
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

const inboxSourceId = (name, it) => {
  if (it.sourceId && typeof it.sourceId === 'string') return it.sourceId;
  const stableId = it.sourceEventId
    ? String(it.sourceEventId)
    : `hash:${createHash('sha256').update(`${it.at ?? ''}\0${it.text ?? ''}`).digest('hex').slice(0, 16)}`;
  return `inbox:${it.session ?? name}:${stableId}`;
};

function recordEvidenceForInbox(bank, name, inboxItems, dry) {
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

function isDecisionRelevantToGroup(p, name) {
  const prefix = `groups/${name}/`;
  return Array.isArray(p?.targets) && p.targets.some(t => (
    t?.group === name || t?.target === 'me.md' || String(t?.target ?? '').startsWith(prefix)
  ));
}

function recordGroupEventStates({ bank, name, at, messages, evidenceRefs, flags, unprocessedScan, unprocessedSort = [], processedIds, linkedInboxItems }) {
  const flaggedNs = new Set(flags.map(f => f.n));
  const unprocessedScanNs = new Set(unprocessedScan.map(u => u.n));
  const unprocessedSortById = new Map(unprocessedSort.map(u => [String(u.id), u]));
  for (const m of messages) {
    const sid = eventSourceId(m);
    const evidenceRef = evidenceRefs.get(sid) ?? evRefFor(sid);
    let state: 'pending' | 'scanned' | 'applied' | 'failed' | 'skipped' = 'scanned';
    let errorCode;
    if (unprocessedScanNs.has(m.n)) { state = 'failed'; errorCode = 'scan_unprocessed'; }
    else if (unprocessedSortById.has(String(m.n))) { state = 'failed'; errorCode = unprocessedSortById.get(String(m.n)).code || 'sort_unprocessed'; }
    else if (flaggedNs.has(m.n) && !processedIds.has(String(m.n))) { state = 'failed'; errorCode = 'flag_unprocessed'; }
    else if (flaggedNs.has(m.n)) { state = 'applied'; }
    updateEventGroupState(bank, sid, { evidenceRef, group: name, state, at, ...(errorCode ? { errorCode } : {}) });
  }
  const messagesBySourceId = new Map(messages.map(m => [eventSourceId(m), m]));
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

function markGroupEventsFailed(bank, name, at, messages, evidenceRefs, errorCode) {
  for (const m of messages) {
    const sid = eventSourceId(m);
    const evidenceRef = evidenceRefs.get(sid) ?? evRefFor(sid);
    try { updateEventGroupState(bank, sid, { evidenceRef, group: name, state: 'failed', at, errorCode }); }
    catch (e) { console.error(`bank: group learn: ${name}: event state ${evidenceRef}: ${/** @type {Error} */ (e).message}`); }
  }
}

export async function learnGroup({ name, bank = BANK, dry = false, nowMs = Date.now(), sinceMs, ask = askModel, reader = readOwnerMessages, writeReport, otherGroups = [], promptsDir = DEFAULT_PROMPTS_DIR, sharedScanCache = null }: { name: string; bank?: string; dry?: boolean; nowMs?: number; sinceMs?: number; ask?: any; reader?: any; writeReport?: (result: any) => void; otherGroups?: string[]; promptsDir?: string; sharedScanCache?: Map<string, any> | null }): Promise<any> {
  let cost = 0;
  let tokens = null;
  let hasCost = false;
  let pendingIssues = [];
  let loadedMessages = [];
  let evidenceRefs = new Map();
  let previouslyCommitted = [];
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
      writtenFiles: summary.writtenFiles, plannedIncidents: applied.plannedIncidents, allProposals,
      proposals, day,
      processedRaw: summary.processedRaw, shouldAdvance, at: ctx.at,
      prevCursor: ctx.prevCursor, resolvedSince: ctx.resolvedSince, cost, tokens,
      flags: model.flags, inboxItems: inboxWithRefs,
      runNumber: ctx.runNumber, prevRuns: ctx.prevRuns,
      pendingIssues, nextSeen: summary.nextSeen, result: summary.result, writeReport,
    });
    if (commit.error) {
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
    });
    summary.result.createdRefs = commit.created ?? [];
    summary.result.updatedRefs = commit.updated ?? [];
    if (proposals.length) summary.result.proposalDay = day;
    return summary.result;
  } catch (e) {
    if (!dry) markGroupEventsFailed(bank, name, ctx.at, loadedMessages, evidenceRefs, 'run_failed');
    console.error(`bank: group learn: ${name}: ${/** @type {Error} */ (e).message}`);
    return {
      group: name, report: '', diff: '', cost, tokens, hasCost, changed: [], meProposals: [], unsure: [],
      issues: pendingIssues, handoffs: [], acceptedMsgKeys: [],
      createdRefs: [], updatedRefs: [], previouslyCommitted, error: /** @type {Error} */ (e).message,
    };
  }
}

function parseSince(value, nowMs) {
  let m = /^(\d+)d$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 86400000;
  m = /^(\d+)h$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 3600000;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function parseLearnArgs(args: string[]): { error?: string; group?: string; dry?: boolean; since?: string; nowMs?: number } {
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

function sharedBotsMap(bank, listedNames) {
  const listed = new Set(listedNames);
  const byBot = new Map();
  let groups = [];
  try { groups = readGroups(bank).filter(g => listed.has(g.name)); }
  catch { return new Map(); }
  for (const g of groups) {
    for (const b of g.bots) {
      const key = realOrSelf(resolve(b));
      const set = byBot.get(key) || new Set();
      set.add(g.name);
      byBot.set(key, set);
    }
  }
  const peers = new Map();
  for (const name of listedNames) peers.set(name, new Set());
  for (const set of byBot.values()) {
    if (set.size < 2) continue;
    for (const a of set) {
      for (const b of set) {
        if (a !== b) peers.get(a)?.add(b);
      }
    }
  }
  const out = new Map();
  for (const [name, set] of peers) out.set(name, [...set].sort());
  return out;
}

function resolveLearnRun(args, bank) {
  const opts = parseLearnArgs(args);
  if (opts.error) { console.error(usageError('group', `${opts.error}\n${LEARN_USAGE}`)); return { errorCode: 2 }; }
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

function formatUsage(res) {
  const lines = [];
  if (res.hasCost || !res.tokens) lines.push(`Cost: $${res.cost.toFixed(4)}\n`);
  if (res.tokens) {
    const t = res.tokens;
    lines.push(`Tokens: ${t.input} in, ${t.output} out, ${t.thinking} thinking, ${t.cacheRead} cache read, ${t.total} total\n`);
  }
  return lines.join('');
}

async function runOneGroup({ name, bank, dry, nowMs, sinceMs, ask, reader, otherGroups, promptsDir, sharedScanCache, out, tryOut }) {
  if (!tryOut(`# Group ${name}\n`)) return { fatal: true };
  const writeReport = dry ? undefined : res => {
    out(res.report.endsWith('\n') ? res.report : `${res.report}\n`);
    out(formatUsage(res));
  };
  let res;
  try {
    res = await learnGroup({ name, bank, dry, nowMs, sinceMs, ask, ...(reader ? { reader } : {}), writeReport, otherGroups, ...(promptsDir ? { promptsDir } : {}), sharedScanCache });
  } catch (e) {
    const msg = /** @type {Error} */ (e).message;
    console.error(`bank: group learn: ${name}: ${msg}`);
    tryOut(`${name}: error: ${msg}\n`);
    return { errorCode: 1, error: msg };
  }
  if (res.error) {
    tryOut(`${name}: error: ${res.error}\n`);
    return { errorCode: 1, error: res.error, previouslyCommitted: res.previouslyCommitted ?? [] };
  }
  if (dry) {
    const diff = !res.diff || res.diff.endsWith('\n') ? res.diff : `${res.diff}\n`;
    const report = res.report.endsWith('\n') ? res.report : `${res.report}\n`;
    if (!tryOut(`${diff}${report}${formatUsage(res)}`)) return { fatal: true };
  }
  if (res.incomplete) {
    return { errorCode: 1, error: (res.incompleteReasons ?? []).join('; ') || 'incomplete run', result: res };
  }
  return { result: res };
}

function reportUnacceptedHandoffs(results, tryOut) {
  const byKey = new Map();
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
      if (entry.handoffs.has(res.group)) res.unsure.push({ text, words: entry.words, reply: entry.reply });
    }
    if (!tryOut(`- unsure: ${text} (owner words: "${oneLine(entry.words)}")\n  - ${replyLine(entry.reply)}\n`)) return false;
  }
  return true;
}

export async function runLearn(args: string[] = [], { bank = BANK, ask, reader, out = s => writeFileSync(1, s), promptsDir }: { bank?: string; ask?: any; reader?: any; out?: (s: string) => void; promptsDir?: string } = {}) {
  const resolved = resolveLearnRun(args, bank);
  if (resolved.errorCode) return resolved.errorCode;
  const startedAt = new Date(resolved.nowMs).toISOString();
  const runId = randomUUID().replaceAll('-', '').slice(0, 12);
  const tryOut = s => {
    try { out(s); return true; }
    catch (e) { console.error(`bank: group learn: output failed: ${/** @type {Error} */ (e).message}`); return false; }
  };
  let code = 0;
  const results = [];
  const receiptGroups = [];
  const sharedScanCache = new Map();
  for (const name of resolved.names) {
    const step = await runOneGroup({
      name, bank, dry: resolved.dry, nowMs: resolved.nowMs, sinceMs: resolved.sinceMs,
      ask, reader, otherGroups: resolved.peersByGroup.get(name) ?? [], promptsDir, sharedScanCache, out, tryOut,
    });
    if (step.fatal) return 1;
    if (step.errorCode) {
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
  if (!resolved.dry) {
    const proposalDays = new Set(results.map(r => r.proposalDay).filter(Boolean));
    for (const day of proposalDays) orderDayProposals(day, { bank });
    const receiptFile = writeReceipt({
      version: LEARN_RECEIPT_VERSION,
      date: today(new Date(resolved.nowMs)),
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: code === 0,
      groups: receiptGroups,
    }, bank);
    if (!tryOut(`Receipt: ${receiptFile}\n`)) return 1;
  }
  if (!reportUnacceptedHandoffs(results, tryOut)) return 1;
  return code;
}
