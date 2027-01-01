// Group learn apply: resolves proposal points against guide and howto files and applies them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { guidePath, howtoDir, normDroppedLine, mePath, parseCaseRow } from '../../entity/group-memory.ts';
import { INCIDENT_CAUSES, compareEventToRejection } from '../../entity/learn-incidents.ts';
import { appendLine, findLineIndex, normalizeSection, replaceLine, sectionRange, stripDash } from '../../entity/rule-text.ts';
import { clipText, oneLine, stripRuleMarker, type LearnFile, type LearnMessage, type LearnInboxItem, type SortPoint } from './learn-model.ts';

interface TargetInfo { target: string; isNew: boolean; targetPath: string; label: string; before: string }
interface ApplySource { eventId: string; sourceId: string | null; evidenceRef: string | null; ownerWords: string; agentReply: string; at: string | null; repo: string | null; session: string | null }
interface ApplyEvent { id: string; pointIds?: string[] }
interface ApplyPriorDecision { day?: unknown; number?: unknown; decision?: { status?: unknown; at?: unknown; reason?: unknown }; [key: string]: unknown }
interface PriorDecisionInfo { day?: unknown; number?: unknown; status: string; at: unknown; reason?: unknown; source?: string; [key: string]: unknown }
interface ProposalTarget { group: string; target: string; before: string; after?: string; text: string; section?: string; ownerWords: string; agentReply: string }
interface ChangeItem { id: string; file: string; before: string; after: string; words: string; reply: string; guidePointer?: string }
interface MeProposal { line: string; words: string; reply: string }
interface UnsureItem { text: string; words: string; reply: string }
interface DroppedPoint { reason: string; words: string }
interface RepeatEntry { rule: string | null; file: string; words: string; incidentIndex: number | null }
interface PlannedIncident { lessonKey: string; group: string; target: string; text: string; sourceId: string | null; evidenceRef: string | null; eventAt: string | null; kind: string; cause: string }
interface ProposalItem {
  op: unknown;
  targets: ProposalTarget[];
  title: unknown;
  situation: unknown;
  rule: unknown;
  reason: unknown;
  recommendation: 'accept' | 'reject';
  answers: unknown;
  evidenceIds: string[];
  sources: Array<Record<string, string>>;
  notChecked?: unknown;
  priorDecision?: PriorDecisionInfo;
  reconsideration?: boolean;
  guidePointer?: unknown;
  status: 'waiting';
}
export interface ApplyResult {
  changes: ChangeItem[];
  meProposals: MeProposal[];
  proposalItems: ProposalItem[];
  facts: Array<{ text: unknown; words: string; reply: string }>;
  unsure: UnsureItem[];
  unsureBy: Map<string, string>;
  dropped: DroppedPoint[];
  repeats: RepeatEntry[];
  plannedIncidents: PlannedIncident[];
  processedIds: Set<string>;
  handoffs: Array<{ id: string; toGroup: unknown; reason: unknown; words: string; reply: string }>;
}

const EMPTY_SOURCE: ApplySource = { eventId: '', sourceId: null, evidenceRef: null, ownerWords: '', agentReply: '', at: null, repo: null, session: null };

const modelLine = (value: unknown) => stripRuleMarker(String(value ?? '').trim()).trim();

const HOWTO_RE = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/;
const DEC_ID_RE = /^dec:(\d{4}-\d{2}-\d{2})#(\d+)$/;
const RULE_ID_RE = /^(.+)#L(\d+)$/;

export function loadFiles(name: string, bank: string): Map<string, LearnFile> {
  const files = new Map<string, LearnFile>();
  const gp = guidePath(name, bank);
  const gText = existsSync(gp) ? readFileSync(gp, 'utf8') : '';
  files.set('guide', { target: 'guide', path: gp, label: 'guide.md', before: gText, text: gText });
  const hd = howtoDir(name, bank);
  if (!existsSync(hd)) return files;
  const names = readdirSync(hd).filter(f => f.endsWith('.md')).sort();
  for (const f of names) {
    const p = join(hd, f);
    const txt = readFileSync(p, 'utf8');
    files.set(`howto:${f}`, { target: `howto:${f}`, path: p, label: `howto/${f}`, before: txt, text: txt });
  }
  return files;
}

function loadTargetInfo(files: Map<string, LearnFile>, name: string, bank: string, target: string): TargetInfo | null {
  if (target === 'me') {
    const mp = mePath(bank);
    const before = existsSync(mp) ? readFileSync(mp, 'utf8') : '';
    return { target: 'me', isNew: false, targetPath: 'me.md', label: 'me.md', before };
  }
  const entry = files.get(target);
  if (entry) {
    return { target, isNew: false, targetPath: `groups/${name}/${entry.label}`, label: entry.label, before: entry.before };
  }
  if (target.startsWith('howto:')) {
    const file = target.slice('howto:'.length);
    if (!HOWTO_RE.test(file)) return null;
    const path = join(howtoDir(name, bank), file);
    const exists = existsSync(path);
    const before = exists ? readFileSync(path, 'utf8') : '';
    return { target, isNew: !exists, targetPath: `groups/${name}/howto/${file}`, label: `howto/${file}`, before };
  }
  return null;
}

function resolveSourcesForPoint(eventIds: unknown, byN: Map<number, LearnMessage>, byI: Map<string, LearnInboxItem>): ApplySource[] {
  const sources: ApplySource[] = [];
  const seen = new Set<string>();
  for (const rawId of Array.isArray(eventIds) ? eventIds : []) {
    if (typeof rawId !== 'string') continue;
    const id = rawId;
    if (seen.has(id)) continue;
    seen.add(id);
    if (/^i\d+$/.test(id)) {
      const it = byI.get(id);
      if (!it) continue;
      sources.push({
        eventId: id,
        sourceId: it.sourceId ?? (it.sourceEventId ? `inbox:${it.session ?? 'unknown'}:${it.sourceEventId}` : null),
        evidenceRef: it.evidenceRef ?? null,
        ownerWords: String(it.text ?? ''),
        agentReply: '',
        at: it.at ?? null,
        repo: null,
        session: it.session ?? null,
      });
      continue;
    }
    const m = byN.get(Number(id));
    if (!m) continue;
    sources.push({
      eventId: id,
      sourceId: m.sourceId ?? null,
      evidenceRef: m.evidenceRef ?? null,
      ownerWords: String(m.msg ?? ''),
      agentReply: String(m.before ?? ''),
      at: m.at ?? m.d ?? null,
      repo: m.cwd ?? null,
      session: m.session ?? m.sid ?? null,
    });
  }
  return sources;
}

function repeatEntriesForSources({ rule, file, sources, incidentIndexes = [] }: {
  rule: string | null;
  file: string;
  sources: ApplySource[];
  incidentIndexes?: number[];
}): RepeatEntry[] {
  return (sources.length ? sources : [EMPTY_SOURCE]).map((s, i) => ({
    rule,
    file,
    words: oneLine(s.ownerWords),
    incidentIndex: incidentIndexes[i] ?? null,
  }));
}

function resolveRepeatRule(p: SortPoint, { files, name, bank }: { files: Map<string, LearnFile>; name: string; bank: string }): { rule: string; file: string } | null {
  const ruleId = typeof p.existingRuleId === 'string' ? p.existingRuleId.trim() : '';
  const m = RULE_ID_RE.exec(ruleId);
  if (!m) return null;
  const lineNumber = Number(m[2]);
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return null;
  const info = loadTargetInfo(files, name, bank, m[1]);
  if (!info || info.isNew) return null;
  const lines = info.before.split('\n');
  if (lineNumber > lines.length) return null;
  const rule = stripDash(lines[lineNumber - 1]);
  if (!rule) return null;
  return { rule, file: info.targetPath };
}

function findMatchingDroppedCases(cases: Array<Record<string, any>>, line: string, { allowSubstring }: { allowSubstring: boolean }) {
  const want = normDroppedLine(line);
  const out: Array<{ rule: string; date: string }> = [];
  if (!want) return out;
  for (const c of cases || []) {
    const row = parseCaseRow(c);
    if (!row) continue;
    const have = normDroppedLine(row.rule);
    if (!have) continue;
    if (want === have || (allowSubstring && Math.min(want.length, have.length) >= 12 && (want.includes(have) || have.includes(want)))) {
      out.push(row);
    }
  }
  return out;
}

interface CurrentRuleLine { targetPath: string; line: string; norm: string }

function collectCurrentRules({ name, bank, files }: { name: string; bank: string; files: Map<string, LearnFile> }): CurrentRuleLine[] {
  const out: CurrentRuleLine[] = [];
  const add = (targetPath: string, content: string) => {
    for (const raw of String(content ?? '').split('\n')) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const line = stripDash(trimmed);
      const norm = normDroppedLine(line);
      if (norm) out.push({ targetPath, line, norm });
    }
  };
  const mp = mePath(bank);
  add('me.md', existsSync(mp) ? readFileSync(mp, 'utf8') : '');
  for (const entry of files.values()) add(`groups/${name}/${entry.label}`, entry.before);
  return out;
}

function collectRejectionCandidates({ rawText, normText, allowSubstring, priorDecisions, cited, cases }: {
  rawText: string;
  normText: string;
  allowSubstring: boolean;
  priorDecisions: ApplyPriorDecision[];
  cited: PriorDecisionInfo | null;
  cases: Array<Record<string, any>>;
}): Array<{ at: unknown; decision: PriorDecisionInfo }> {
  const out: Array<{ at: unknown; decision: PriorDecisionInfo }> = [];
  if (cited?.status === 'rejected') out.push({ at: cited.at, decision: cited });
  for (const d of priorDecisions) {
    if (!d || typeof d !== 'object') continue;
    if (d.decision?.status !== 'rejected') continue;
    if (cited && cited.status === 'rejected' && cited.day === d.day && cited.number === d.number) continue;
    const targets: unknown[] = Array.isArray(d.targets) ? d.targets : [];
    const hit = targets.some(t => {
      if (!t || typeof t !== 'object') return false;
      const text = (t as Record<string, unknown>).text;
      return typeof text === 'string' && normDroppedLine(text) === normText;
    });
    if (!hit) continue;
    const at = d.decision?.at ?? null;
    out.push({
      at,
      decision: {
        day: d.day,
        number: d.number,
        status: 'rejected',
        at,
        ...(typeof d.decision?.reason === 'string' && d.decision.reason ? { reason: d.decision.reason } : {}),
      },
    });
  }
  if (normText) {
    for (const row of findMatchingDroppedCases(cases, rawText, { allowSubstring })) {
      out.push({ at: row.date, decision: { status: 'rejected', at: row.date, source: 'cases.jsonl' } });
    }
  }
  return out;
}

function pickLatestRejection(candidates: Array<{ at: unknown; decision: PriorDecisionInfo }>): { at: unknown; decision: PriorDecisionInfo } | null {
  let best: { at: unknown; decision: PriorDecisionInfo } | null = null;
  let bestMs = -Infinity;
  for (const c of candidates) {
    const ms = Date.parse(String(c.at ?? ''));
    const value = Number.isFinite(ms) ? ms : -Infinity;
    if (!best || value > bestMs) { best = c; bestMs = value; }
  }
  return best;
}

function findPriorDecision(evidenceIds: unknown, priorDecisionsById: Map<string, ApplyPriorDecision>): PriorDecisionInfo | null {
  for (const rawId of Array.isArray(evidenceIds) ? evidenceIds : []) {
    if (typeof rawId !== 'string' || !DEC_ID_RE.test(rawId)) continue;
    const found = priorDecisionsById.get(rawId);
    if (found) {
      return {
        day: found.day,
        number: found.number,
        status: typeof found.decision?.status === 'string' ? found.decision.status : 'waiting',
        at: found.decision?.at ?? null,
        ...(typeof found.decision?.reason === 'string' && found.decision.reason ? { reason: found.decision.reason } : {}),
      };
    }
  }
  return null;
}

function enforceRecommendation(answers: unknown, notChecked: unknown, modelRec: unknown): 'accept' | 'reject' {
  const allYes = Array.isArray(answers) && answers.length === 4 && answers.every(a => a === 'yes');
  if (allYes && (!Array.isArray(notChecked) || notChecked.length === 0) && modelRec === 'accept') {
    return 'accept';
  }
  return 'reject';
}

function buildProposalTargets({ name, op, info, beforeLine, afterLine, section, guidePointer, guideBefore }: {
  name: string;
  op: unknown;
  info: TargetInfo;
  beforeLine: string;
  afterLine: string;
  section: string;
  guidePointer: unknown;
  guideBefore: string;
}): ProposalTarget[] {
  const primary = {
    group: name,
    target: info.targetPath,
    before: beforeLine,
    text: afterLine,
    ...(section ? { section } : {}),
    ownerWords: '',
    agentReply: '',
  };
  if (info.isNew && op === 'add' && typeof guidePointer === 'string' && guidePointer.trim()) {
    const hasIndex = sectionRange(guideBefore.split(/\r?\n/), 'Index') !== null;
    return [
      primary,
      {
        group: name,
        target: `groups/${name}/guide.md`,
        before: '',
        text: guidePointer.trim(),
        ...(hasIndex ? { section: 'Index' } : {}),
        ownerWords: '',
        agentReply: '',
      },
    ];
  }
  return [primary];
}

export function applyPoints({
  points,
  events,
  messages,
  inboxItems,
  files,
  cases,
  name,
  bank,
  otherGroups = [],
  priorDecisions = [],
  clipReply = (s: string) => s,
}: {
  points: SortPoint[];
  events?: ApplyEvent[];
  messages: LearnMessage[];
  inboxItems: LearnInboxItem[];
  files: Map<string, LearnFile>;
  cases: Array<Record<string, unknown>>;
  name: string;
  bank: string;
  otherGroups?: string[];
  priorDecisions?: ApplyPriorDecision[];
  clipReply?: (reply: string) => string;
}): ApplyResult {
  const byN = new Map<number, LearnMessage>(messages.map(m => [m.n, m]));
  const byI = new Map<string, LearnInboxItem>(inboxItems.map(it => [it.id, it]));
  const currentRules = collectCurrentRules({ name, bank, files });
  const priorDecisionsById = new Map<string, ApplyPriorDecision>();
  for (const d of priorDecisions) {
    if (d && typeof d.day === 'string' && typeof d.number === 'number' && Number.isInteger(d.number)) {
      priorDecisionsById.set(`dec:${d.day}#${d.number}`, d);
    }
  }

  const changes: ChangeItem[] = [];
  const meProposals: MeProposal[] = [];
  const proposalItems: ProposalItem[] = [];
  const facts: Array<{ text: unknown; words: string; reply: string }> = [];
  const unsure: UnsureItem[] = [];
  const unsureBy = new Map<string, string>();
  const dropped: DroppedPoint[] = [];
  const repeats: RepeatEntry[] = [];
  const plannedIncidents: PlannedIncident[] = [];
  const processedIds = new Set<string>();
  const failedEventIds = new Set<string>();
  const handoffs: Array<{ id: string; toGroup: unknown; reason: unknown; words: string; reply: string }> = [];
  const pendingProposals: Array<{ p: SortPoint; info: TargetInfo; sources: ApplySource[]; beforeLine: string; afterLine: string; section: string; priorDecision: PriorDecisionInfo | null; reconsideration: boolean }> = [];

  const failPoint = (p: SortPoint, reason: string, sources: ApplySource[]) => {
    console.error(`bank: group learn: ${reason}`);
    const first = sources[0] ?? EMPTY_SOURCE;
    unsure.push({ text: `not applied: ${reason}`, words: first.ownerWords, reply: first.agentReply });
    for (const eid of p.eventIds ?? []) failedEventIds.add(eid);
  };

  for (const p of points ?? []) {
    const sources = resolveSourcesForPoint(p.eventIds, byN, byI);
    const primarySource = sources[0] ?? EMPTY_SOURCE;

    if (p.kind === 'drop') {
      for (const s of sources.length ? sources : [EMPTY_SOURCE]) {
        dropped.push({ reason: oneLine(p.reason), words: oneLine(s.ownerWords) });
      }
      continue;
    }
    if (p.kind === 'other_group') {
      if (typeof p.group !== 'string' || !otherGroups.includes(p.group)) {
        failPoint(p, `unknown other group for ${p.id}: ${clipText(p.group, 80)}`, sources);
        continue;
      }
      for (const s of sources) {
        if (/^i\d+$/.test(s.eventId)) {
          failPoint(p, `other_group is only allowed for transcript events, not inbox item ${s.eventId}`, sources);
          continue;
        }
        handoffs.push({ id: s.eventId, toGroup: p.group, reason: p.reason, words: s.ownerWords, reply: s.agentReply });
      }
      continue;
    }
    if (p.kind === 'fact') {
      facts.push({ text: p.reason, words: primarySource.ownerWords, reply: primarySource.agentReply });
      continue;
    }
    if (p.kind === 'unclear') {
      const nc = Array.isArray(p.notChecked) && p.notChecked.length ? ` (not checked: ${p.notChecked.join(', ')})` : '';
      const text = `${p.reason}${nc}`;
      unsure.push({ text, words: primarySource.ownerWords, reply: primarySource.agentReply });
      for (const s of sources) unsureBy.set(s.eventId, text);
      continue;
    }
    if (p.kind === 'repeat') {
      const notCheckedNotes = Array.isArray(p.notChecked) ? p.notChecked.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
      const existing = resolveRepeatRule(p, { files, name, bank });
      const rule = existing ? existing.rule : null;
      const file = existing ? existing.file : '';
      if (notCheckedNotes.length) {
        const text = `repeat not checked: ${notCheckedNotes.join(', ')}`;
        unsure.push({ text, words: primarySource.ownerWords, reply: primarySource.agentReply });
        for (const s of sources) unsureBy.set(s.eventId, text);
        repeats.push(...repeatEntriesForSources({ rule, file, sources }));
        continue;
      }
      if (!existing) {
        repeats.push(...repeatEntriesForSources({ rule, file, sources }));
        continue;
      }
      const repeatKind = p.signal === 'correction' || p.signal === 'reminder' ? p.signal : 'other';
      const repeatCause = typeof p.cause === 'string' && INCIDENT_CAUSES.includes(p.cause) ? p.cause : 'unknown';
      const incidentIndexes: number[] = [];
      for (const s of sources.length ? sources : [EMPTY_SOURCE]) {
        incidentIndexes.push(plannedIncidents.push({
          lessonKey: `${existing.file}\0${existing.rule.toLowerCase()}`,
          group: name,
          target: existing.file,
          text: existing.rule,
          sourceId: s.sourceId ?? null,
          evidenceRef: s.evidenceRef ?? null,
          eventAt: s.at ?? null,
          kind: repeatKind,
          cause: repeatCause,
        }) - 1);
      }
      repeats.push(...repeatEntriesForSources({ rule: existing.rule, file: existing.file, sources, incidentIndexes }));
      continue;
    }
    if (p.kind === 'proposal') {
      if (typeof p.target !== 'string') continue;
      const info = loadTargetInfo(files, name, bank, p.target);
      if (!info) {
        failPoint(p, `unknown or invalid target for ${p.id}: ${clipText(p.target, 80)}`, sources);
        continue;
      }

      const priorDecision = findPriorDecision(p.evidenceIds, priorDecisionsById);
      let effectivePriorDecision: PriorDecisionInfo | null = priorDecision;
      let effectiveSources = sources;
      let reconsideration = false;
      let beforeLine = '';
      let afterLine = '';
      const section = normalizeSection(p.section);

      if (p.op === 'add' || p.op === 'edit') {
        const rawText = modelLine(p.text);
        const normText = normDroppedLine(rawText);
        if (normText) {
          const match = currentRules.find(r => r.norm === normText);
          if (match) {
            const notCheckedNotes = Array.isArray(p.notChecked) ? p.notChecked.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
            if (notCheckedNotes.length) {
              const text = `proposal not checked: ${notCheckedNotes.join(', ')}`;
              unsure.push({ text, words: primarySource.ownerWords, reply: primarySource.agentReply });
              for (const s of sources) unsureBy.set(s.eventId, text);
              repeats.push(...repeatEntriesForSources({ rule: match.line, file: match.targetPath, sources }));
              continue;
            }
            const dupKind = p.signal === 'correction' ? 'correction' : (p.signal === 'reminder' ? 'reminder' : 'ambiguous');
            const incidentIndexes: number[] = [];
            for (const s of sources.length ? sources : [EMPTY_SOURCE]) {
              incidentIndexes.push(plannedIncidents.push({
                lessonKey: `${match.targetPath}\0${match.line.toLowerCase()}`,
                group: name,
                target: match.targetPath,
                text: match.line,
                sourceId: s.sourceId ?? null,
                evidenceRef: s.evidenceRef ?? null,
                eventAt: s.at ?? null,
                kind: dupKind,
                cause: 'unknown',
              }) - 1);
            }
            repeats.push(...repeatEntriesForSources({ rule: match.line, file: match.targetPath, sources, incidentIndexes }));
            continue;
          }
          const rejection = pickLatestRejection(collectRejectionCandidates({
            rawText,
            normText,
            allowSubstring: p.op === 'add',
            priorDecisions,
            cited: priorDecision,
            cases,
          }));
          if (rejection) {
            const afterSources = sources.filter(s => compareEventToRejection(s.at, rejection.at) === 'after');
            if (afterSources.length === 0) {
              unsure.push({
                text: 'skipped dropped line: event time is not after rejection',
                words: primarySource.ownerWords,
                reply: primarySource.agentReply,
              });
              continue;
            }
            effectiveSources = afterSources;
            reconsideration = true;
            effectivePriorDecision = rejection.decision;
          }
        }
      }

      if (p.op === 'add') {
        const line = modelLine(p.text);
        if (!line) {
          failPoint(p, `empty add proposal for ${p.id}`, sources);
          continue;
        }
        beforeLine = '';
        afterLine = `- ${stripDash(line)}`;
      } else if (p.op === 'edit') {
        const oldRaw = modelLine(p.before);
        const newLine = stripDash(modelLine(p.text));
        if (!oldRaw || !newLine) {
          failPoint(p, `empty edit proposal for ${p.id}`, sources);
          continue;
        }
        const lines = info.before.split('\n');
        const idx = findLineIndex(lines, oldRaw);
        if (idx < 0) {
          failPoint(p, `line not found for edit in ${info.label}: ${clipText(oldRaw, 120)}`, sources);
          continue;
        }
        beforeLine = lines[idx];
        afterLine = replaceLine(beforeLine, newLine);
      } else if (p.op === 'delete') {
        const oldRaw = modelLine(p.before);
        if (!oldRaw) {
          failPoint(p, `empty delete proposal for ${p.id}`, sources);
          continue;
        }
        const lines = info.before.split('\n');
        const idx = findLineIndex(lines, oldRaw);
        if (idx < 0) {
          failPoint(p, `line not found for delete in ${info.label}: ${clipText(oldRaw, 120)}`, sources);
          continue;
        }
        beforeLine = lines[idx];
        afterLine = '';
      } else {
        failPoint(p, `invalid op for ${p.id}: ${String(p.op)}`, sources);
        continue;
      }

      pendingProposals.push({ p, info, sources: effectiveSources, beforeLine, afterLine, section, priorDecision: effectivePriorDecision, reconsideration });
    }
  }

  for (const cand of pendingProposals) {
    const { p, info, beforeLine, afterLine, section, priorDecision, reconsideration } = cand;
    const rawEventIds = p.eventIds ?? [];
    const survivingSources = cand.sources.filter(s => !failedEventIds.has(s.eventId));
    if (rawEventIds.length > 0 && survivingSources.length === 0) continue;

    const primarySource = survivingSources[0] ?? cand.sources[0] ?? EMPTY_SOURCE;
    const notChecked = Array.isArray(p.notChecked) ? p.notChecked : [];
    const recommendation = enforceRecommendation(p.answers, notChecked, p.recommendation);
    const ownerWordsClip = primarySource.ownerWords;
    const agentReplyClip = clipReply(primarySource.agentReply);
    const targets = buildProposalTargets({
      name,
      op: p.op,
      info,
      beforeLine,
      afterLine,
      section,
      guidePointer: p.guidePointer,
      guideBefore: files.get('guide')?.before ?? '',
    });

    const formattedSources = survivingSources.map(s => ({
      ...(s.sourceId ? { sourceId: s.sourceId } : {}),
      ...(s.evidenceRef ? { evidenceRef: s.evidenceRef } : {}),
      ...(s.at ? { at: s.at } : {}),
      ...(s.repo ? { repo: s.repo } : {}),
      ...(s.session ? { session: s.session } : {}),
    }));

    const item: ProposalItem = {
      op: p.op,
      targets,
      title: p.title,
      situation: p.situation,
      rule: p.rule,
      reason: p.reason,
      recommendation,
      answers: p.answers,
      evidenceIds: [...new Set((p.evidenceIds ?? []).filter((x): x is string => typeof x === 'string'))],
      sources: formattedSources,
      ...(notChecked.length ? { notChecked } : {}),
      ...(priorDecision ? { priorDecision } : {}),
      ...(reconsideration ? { reconsideration: true } : {}),
      ...(info.isNew && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
      status: 'waiting',
    };
    proposalItems.push(item);

    if (info.target === 'me') {
      meProposals.push({ line: afterLine || beforeLine, words: ownerWordsClip, reply: agentReplyClip });
    } else {
      const entry = files.get(info.target);
      if (entry) {
        if (p.op === 'add') entry.text = appendLine(entry.text, afterLine);
        else if (p.op === 'edit') {
          const ls = entry.text.split('\n');
          const idx = findLineIndex(ls, beforeLine);
          if (idx >= 0) { ls[idx] = afterLine; entry.text = ls.join('\n'); }
        } else if (p.op === 'delete') {
          const ls = entry.text.split('\n');
          const idx = findLineIndex(ls, beforeLine);
          if (idx >= 0) { ls.splice(idx, 1); entry.text = ls.join('\n'); }
        }
      }
      changes.push({
        id: p.id,
        file: info.label,
        before: p.op === 'add' ? '(none)' : beforeLine,
        after: p.op === 'delete' ? '(removed)' : afterLine,
        words: ownerWordsClip,
        reply: primarySource.agentReply,
        ...(info.isNew && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
      });
    }
  }

  for (const ev of events ?? []) {
    if (!failedEventIds.has(ev.id)) processedIds.add(ev.id);
  }

  return { changes, meProposals, proposalItems, facts, unsure, unsureBy, dropped, repeats, plannedIncidents, processedIds, handoffs };
}
