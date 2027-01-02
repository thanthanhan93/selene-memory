// Learn proposals entity: the one owner of proposal day files, the learn index and proposal statuses.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { cfg } from '../infra/config.ts';
import { writeAtomic } from '../infra/fs.ts';
import { withLock } from '../infra/lock.ts';
import { redact, secretHits } from '../infra/secrets.ts';
import { DATE_RE } from '../infra/time.ts';
import { cacheRoot, initCacheDir } from './cache.ts';
import { groupsRoot, readCases } from './group-memory.ts';
import { readEvidence } from './owner-events.ts';
import { ruleKey } from './rule-text.ts';

export const LEARN_DIR_NAME = 'learn';
export const PROPOSAL_STATUSES = ['waiting', 'accepted', 'rejected', 'failed'];
const PROPOSAL_OPS = ['add', 'edit', 'delete'];

const RECORD_STATUSES = ['waiting', 'accepted'];
const INDEX_VERSION = 4;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const EXPLAIN_FIELDS = ['title', 'situation', 'rule', 'reason', 'recommendation'];

export const learnProposalsDir = (bank: string = bankDir()) => join(groupsRoot(bank), LEARN_DIR_NAME);
export const proposalDayPath = (day: string, bank: string = bankDir()) => join(learnProposalsDir(bank), `${day}.jsonl`);
export const learnIndexPath = (bank: string = bankDir()) => join(cacheRoot(bank), 'learn-index.json');

function assertDay(day: string) {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw new Error(`invalid day ${String(day)} (expected YYYY-MM-DD)`);
  }
}

function normRuleText(text: string) {
  return String(text ?? '').trim().replace(/^-\s+/, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function ruleDedupKey(op: string, text: string, before = '') {
  if (op === 'edit') return `${op}\0${ruleKey(before)}\0${ruleKey(text)}`;
  if (op === 'delete') return `${op}\0${ruleKey(text || before)}`;
  return `${op}\0${ruleKey(text)}`;
}

function proposalTargets(proposal: Record<string, any>): string[] {
  const out = new Set<string>();
  if (Array.isArray(proposal.targets)) {
    for (const entry of proposal.targets) {
      if (entry && typeof entry.target === 'string' && entry.target) out.add(entry.target);
    }
  }
  return [...out];
}

function isPinned(proposal: Record<string, any>) {
  if (proposal.decision?.status !== 'waiting') return true;
  return EXPLAIN_FIELDS.some(f => proposal[f] !== null && proposal[f] !== undefined);
}

export function isMeOnly(proposal: Record<string, any>) {
  return Array.isArray(proposal.targets) && proposal.targets.length > 0 && proposal.targets.every(t => t?.target === 'me.md');
}

function statDay(day: string, bank: string) {
  const s = statSync(proposalDayPath(day, bank));
  return { size: s.size, mtimeMs: s.mtimeMs };
}

const isFailedProposal = (p: Record<string, any>) => p.decision?.status === 'failed';

function buildDayEntry(proposals: Array<Record<string, any>>, stat: { size: number; mtimeMs: number }) {
  return {
    count: proposals.length,
    waiting: proposals.filter(p => p.decision?.status === 'waiting').length,
    accepted: proposals.filter(p => p.decision?.status === 'accepted').length,
    rejected: proposals.filter(p => p.decision?.status === 'rejected').length,
    failed: proposals.filter(isFailedProposal).length,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function indexDayEntry(day: string, proposals: Array<Record<string, any>>, bank: string) {
  return buildDayEntry(proposals, statDay(day, bank));
}

const damagedDayEntry = (stat: { size: number; mtimeMs: number }, error: string): DayIndexEntry => ({
  count: 0,
  waiting: 0,
  accepted: 0,
  rejected: 0,
  failed: 1,
  error,
  size: stat.size,
  mtimeMs: stat.mtimeMs,
});

function clearDayFromByFile(byFile: Record<string, any>, day: string) {
  for (const [target, refs] of Object.entries(byFile)) {
    if (!Array.isArray(refs)) continue;
    const kept = refs.filter((r: any) => r && r.day !== day);
    if (kept.length) byFile[target] = kept;
    else delete byFile[target];
  }
}

function addProposalsToByFile(byFile: Record<string, any>, day: string, proposals: Array<Record<string, any>>) {
  for (const p of proposals) {
    for (const target of proposalTargets(p)) {
      if (!Array.isArray(byFile[target])) byFile[target] = [];
      byFile[target].push({ day, number: p.number });
    }
  }
}

export function withProposalsLock(bank: string, fn: () => any) {
  initCacheDir(bank);
  return withLock(join(cacheRoot(bank), 'learn-proposals'), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: 'learn proposals',
  });
}

export function readDayFile(file: string, day: string): Array<Record<string, any>> {
  const raw = readFileSync(file, 'utf8');
  const out: Array<Record<string, any>> = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let obj;
    try { obj = JSON.parse(s); }
    catch (e) { throw new Error(`groups/${LEARN_DIR_NAME}/${day}.jsonl:${i + 1}: invalid JSON: ${(e as Error).message}`); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`groups/${LEARN_DIR_NAME}/${day}.jsonl:${i + 1}: expected JSON object`);
    }
    out.push(obj);
  }
  return out;
}

export function writeDayFile(file: string, proposals: Array<Record<string, any>>) {
  const content = proposals.length ? proposals.map(p => JSON.stringify(p)).join('\n') + '\n' : '';
  writeAtomic(file, content);
}

function listDayFiles(bank: string): string[] {
  const dir = learnProposalsDir(bank);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map(f => DAY_FILE_RE.exec(f)?.[1])
    .filter((d): d is string => Boolean(d))
    .sort();
}

const isPlainObject = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const sameStringList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

interface DayIndexEntry { count: number; waiting: number; accepted: number; rejected: number; failed: number; error?: string; size: number; mtimeMs: number }
interface LearnIndex { version: number; days: Record<string, DayIndexEntry>; byFile: Record<string, Array<{ day: string; number: number }>> }

function tryReadRawIndex(bank: string): LearnIndex | null {
  const file = learnIndexPath(bank);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || parsed.version !== INDEX_VERSION) return null;
    if (!isPlainObject(parsed.days) || !isPlainObject(parsed.byFile)) return null;
    return parsed as LearnIndex;
  } catch {
    return null;
  }
}

export function updateIndexForDay(day: string, proposals: Array<Record<string, any>>, bank: string) {
  const idx = tryReadRawIndex(bank);
  if (!idx) return rebuildLearnIndex({ bank });
  const expectedDays = listDayFiles(bank);
  const idxDays = Object.keys(idx.days).filter(d => d !== day).sort();
  const otherExpected = expectedDays.filter(d => d !== day);
  if (!sameStringList(idxDays, otherExpected)) return rebuildLearnIndex({ bank });

  idx.days[day] = indexDayEntry(day, proposals, bank);
  clearDayFromByFile(idx.byFile, day);
  addProposalsToByFile(idx.byFile, day, proposals);
  initCacheDir(bank);
  writeAtomic(learnIndexPath(bank), JSON.stringify(idx) + '\n');
  return idx;
}

export function readDayProposals(day: string, { bank = bankDir() }: { bank?: string } = {}) {
  assertDay(day);
  const file = proposalDayPath(day, bank);
  if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
  return readDayFile(file, day);
}

function readIndexedDay(day: string, bank: string, stat: { size: number; mtimeMs: number }): { entry: DayIndexEntry; proposals: Array<Record<string, any>> | null } {
  try {
    const proposals = readDayFile(proposalDayPath(day, bank), day);
    return { entry: buildDayEntry(proposals, stat), proposals };
  } catch (e) {
    return { entry: damagedDayEntry(stat, (e as Error).message), proposals: null };
  }
}

function rebuildLearnIndex({ bank = bankDir() }: { bank?: string } = {}) {
  const idx: LearnIndex = { version: INDEX_VERSION, days: {}, byFile: {} };
  for (const day of listDayFiles(bank)) {
    const { entry, proposals } = readIndexedDay(day, bank, statDay(day, bank));
    idx.days[day] = entry;
    if (proposals) addProposalsToByFile(idx.byFile, day, proposals);
  }
  initCacheDir(bank);
  writeAtomic(learnIndexPath(bank), JSON.stringify(idx) + '\n');
  return idx;
}

const sameDayEntry = (a: DayIndexEntry, b: DayIndexEntry) => (
  a.count === b.count
  && a.waiting === b.waiting
  && a.accepted === b.accepted
  && a.rejected === b.rejected
  && a.failed === b.failed
  && a.error === b.error
  && a.size === b.size
  && a.mtimeMs === b.mtimeMs
);

export function readLearnIndex({ bank = bankDir() }: { bank?: string } = {}) {
  const idx = tryReadRawIndex(bank);
  if (!idx) return rebuildLearnIndex({ bank });
  const dirDays = listDayFiles(bank);
  const dirSet = new Set(dirDays);
  let changed = false;
  for (const day of Object.keys(idx.days)) {
    if (!dirSet.has(day)) {
      delete idx.days[day];
      clearDayFromByFile(idx.byFile, day);
      changed = true;
    }
  }
  for (const day of dirDays) {
    const st = statDay(day, bank);
    const cur = idx.days[day];
    if (cur && !cur.error && cur.size === st.size && cur.mtimeMs === st.mtimeMs) continue;
    const { entry, proposals } = readIndexedDay(day, bank, st);
    if (cur && sameDayEntry(cur, entry)) continue;
    clearDayFromByFile(idx.byFile, day);
    idx.days[day] = entry;
    if (proposals) addProposalsToByFile(idx.byFile, day, proposals);
    changed = true;
  }
  if (changed) {
    initCacheDir(bank);
    writeAtomic(learnIndexPath(bank), JSON.stringify(idx) + '\n');
  }
  return idx;
}

export function listProposalDays({ bank = bankDir() }: { bank?: string } = {}) {
  const idx = readLearnIndex({ bank });
  return Object.entries(idx.days)
    .map(([day, info]) => ({ day, count: Number(info?.count) || 0, waiting: Number(info?.waiting) || 0 }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

export function listProposalsByFile(target: string, { bank = bankDir() }: { bank?: string } = {}) {
  if (typeof target !== 'string' || !target) throw new Error('target file is required');
  const idx = readLearnIndex({ bank });
  const refs = Array.isArray(idx.byFile[target]) ? idx.byFile[target] : [];
  const wantedByDay = new Map<string, Set<number>>();
  for (const ref of refs) {
    if (!ref || typeof ref.day !== 'string' || !Number.isInteger(ref.number)) continue;
    let set = wantedByDay.get(ref.day);
    if (!set) { set = new Set(); wantedByDay.set(ref.day, set); }
    set.add(ref.number);
  }
  const out: Array<Record<string, any>> = [];
  for (const [day, nums] of wantedByDay) {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) continue;
    for (const p of readDayFile(file, day)) {
      if (nums.has(p.number)) out.push(p);
    }
  }
  return out.sort((a, b) => b.day.localeCompare(a.day) || (Number(a.number) || 0) - (Number(b.number) || 0));
}

const EV_REF_RE = /^ev:[0-9a-f]{16}$/;

const distinctWords = (words: unknown[]): string[] => [...new Set(words.filter((w): w is string => typeof w === 'string' && w !== '').map(w => redact(w)))];

export function hydrateProposal(proposal: Record<string, any>, bank: string = bankDir()) {
  if (!proposal || typeof proposal !== 'object') return proposal;
  const sources = Array.isArray(proposal.sources) ? proposal.sources : [];
  const rawEvRefs: string[] = [];
  const seenRefs = new Set<string>();
  for (const s of sources) {
    if (typeof s?.evidenceRef === 'string' && EV_REF_RE.test(s.evidenceRef) && !seenRefs.has(s.evidenceRef)) {
      seenRefs.add(s.evidenceRef);
      rawEvRefs.push(s.evidenceRef);
    }
  }
  for (const id of proposal.evidenceIds ?? []) {
    if (typeof id === 'string' && EV_REF_RE.test(id) && !seenRefs.has(id)) {
      seenRefs.add(id);
      rawEvRefs.push(id);
    }
  }
  if (!rawEvRefs.length) return proposal;

  const loaded = new Map<string, Record<string, any>>();
  const missingEvidenceRefs: string[] = [];
  for (const ref of rawEvRefs) {
    const rec = readEvidence(bank, ref);
    if (rec) loaded.set(ref, rec);
    else missingEvidenceRefs.push(ref);
  }

  const hydratedSources = sources.map((s: any) => {
    const ref = typeof s?.evidenceRef === 'string' ? s.evidenceRef : '';
    const rec = ref ? loaded.get(ref) : null;
    if (!rec) {
      if (ref && EV_REF_RE.test(ref)) return { ...s, missingEvidence: true };
      return s;
    }
    return {
      ...s,
      ownerWords: typeof s.ownerWords === 'string' && s.ownerWords ? s.ownerWords : redact(String(rec.msg ?? '')),
      agentReply: typeof s.agentReply === 'string' && s.agentReply ? s.agentReply : redact(String(rec.before ?? '')),
      ...(s.at ? {} : (rec.at ? { at: rec.at } : {})),
      ...(s.repo ? {} : (rec.repo ? { repo: rec.repo } : {})),
      ...(s.session ? {} : (rec.session ? { session: rec.session } : {})),
    };
  });

  const coveredRefs = new Set(sources.map((s: any) => (typeof s?.evidenceRef === 'string' ? s.evidenceRef : '')));
  const extraSources: Array<Record<string, any>> = [];
  for (const ref of rawEvRefs) {
    if (coveredRefs.has(ref)) continue;
    const rec = loaded.get(ref);
    if (!rec) {
      extraSources.push({ evidenceRef: ref, missingEvidence: true });
      continue;
    }
    const msg = redact(String(rec.msg ?? ''));
    extraSources.push({
      evidenceRef: ref,
      ...(msg ? { ownerWords: msg } : {}),
      ...(rec.at ? { at: rec.at } : {}),
      ...(rec.before ? { agentReply: redact(String(rec.before)) } : {}),
      ...(rec.repo ? { repo: rec.repo } : {}),
      ...(rec.session ? { session: rec.session } : {}),
    });
  }
  const allSources = [...hydratedSources, ...extraSources];

  const evidenceWords = distinctWords(rawEvRefs.map(ref => loaded.get(ref)?.msg));
  const firstLoadedRef = rawEvRefs.find(ref => loaded.has(ref));
  const firstLoaded = firstLoadedRef ? loaded.get(firstLoadedRef) : null;
  const targets = Array.isArray(proposal.targets)
    ? proposal.targets.map((t: any, index: number) => {
      const hasWords = typeof t.ownerWords === 'string' && t.ownerWords !== '';
      const hasReply = typeof t.agentReply === 'string' && t.agentReply !== '';
      if (hasWords && hasReply) return t;
      if (!firstLoaded) return t;
      return {
        ...t,
        ownerWords: hasWords ? t.ownerWords : redact(evidenceWords[index] ?? ''),
        agentReply: hasReply ? t.agentReply : redact(String(firstLoaded.before ?? '')),
      };
    })
    : proposal.targets;
  const carriedWords = [...(Array.isArray(targets) ? targets : []), ...allSources].map((entry: any) => entry?.ownerWords);
  const ownerWords = distinctWords([...carriedWords, ...evidenceWords]).join(' · ');

  return {
    ...proposal,
    targets,
    ...(ownerWords ? { ownerWords } : {}),
    ...(allSources.length ? { sources: allSources } : {}),
    ...(missingEvidenceRefs.length ? { missingEvidence: true, missingEvidenceRefs } : {}),
  };
}

function normTargetPath(target: string) {
  return String(target ?? '').trim();
}

function normalizeSourceEntry(item: Record<string, any>) {
  if (!item || typeof item !== 'object') return null;
  const out = {
    ...(typeof item.sourceId === 'string' && item.sourceId ? { sourceId: item.sourceId } : {}),
    ...(typeof item.evidenceRef === 'string' && item.evidenceRef ? { evidenceRef: item.evidenceRef } : {}),
    ...(typeof item.ownerWords === 'string' ? { ownerWords: redact(item.ownerWords) } : {}),
    ...(typeof item.agentReply === 'string' ? { agentReply: redact(item.agentReply) } : {}),
    ...(typeof item.at === 'string' && item.at ? { at: item.at } : {}),
    ...(typeof item.repo === 'string' && item.repo ? { repo: item.repo } : {}),
    ...(typeof item.session === 'string' && item.session ? { session: item.session } : {}),
  };
  return Object.keys(out).length ? out : null;
}

function sourceKey(s: Record<string, any>) {
  if (s.sourceId) return `id:${s.sourceId}`;
  if (s.evidenceRef) return `ev:${s.evidenceRef}`;
  return `txt:${normRuleText(s.ownerWords)}:${s.at ?? ''}`;
}

function mergeUniqueStrings(existing: string[], incoming: string[]) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(out);
  let changed = false;
  for (const v of incoming ?? []) {
    if (typeof v !== 'string' || !v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    changed = true;
  }
  return { list: out, changed };
}

function mergeUniqueSources(existing: Array<Record<string, any>>, incoming: Array<Record<string, any>>) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(out.map(sourceKey));
  let changed = false;
  for (const raw of incoming ?? []) {
    const norm = normalizeSourceEntry(raw);
    if (!norm) continue;
    const key = sourceKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    changed = true;
  }
  return { list: out, changed };
}

function normalizeTargetEntries(item: Record<string, any>) {
  const withSection = (t: Record<string, any>, base: Record<string, any>) => {
    const section = typeof t.section === 'string' ? t.section.trim() : '';
    return {
      group: String(t.group ?? item.group),
      target: String(t.target ?? ''),
      before: String(t.before ?? ''),
      text: String(t.text ?? ''),
      ...(section ? { section } : {}),
      ownerWords: redact(String(base.ownerWords ?? item.ownerWords ?? '')),
      agentReply: redact(String(base.agentReply ?? item.agentReply ?? '')),
    };
  };
  if (Array.isArray(item.targets) && item.targets.length > 0) {
    return item.targets.map(t => withSection(t, t));
  }
  return [withSection(item, {})];
}

function proposalScope(target: string, group?: string) {
  const t = normTargetPath(target);
  if (t === 'me.md') return 'global';
  if (t) return t;
  return group ? `group:${group}` : 'unknown';
}

function itemDedupKey(item: Record<string, any>, primaryEntry: Record<string, any>) {
  const base = ruleDedupKey(item.op, primaryEntry.text, primaryEntry.before);
  const scope = proposalScope(primaryEntry.target, primaryEntry.group ?? item.group);
  const section = scope !== 'global' && typeof primaryEntry.section === 'string' && primaryEntry.section.trim()
    ? `\0sec:${normRuleText(primaryEntry.section)}`
    : '';
  const scoped = `${base}\0scope:${scope}${section}`;
  if (typeof item.guidePointer === 'string' && item.guidePointer.trim()) {
    return `${scoped}\0ptr:${normRuleText(item.guidePointer)}`;
  }
  return scoped;
}

const sameTargetEntry = (a: Record<string, any>, b: Record<string, any>) => {
  if (a.target !== b.target || a.before !== b.before || a.text !== b.text) return false;
  if (a.target === 'me.md') return a.group === b.group;
  return a.group === b.group && (a.section ?? '') === (b.section ?? '');
};

export function recordProposalsWithRefs(day: string, items: Array<Record<string, any>>, { bank = bankDir(), now = new Date().toISOString() }: { bank?: string; now?: string } = {}) {
  assertDay(day);
  if (!Array.isArray(items)) throw new Error('proposals items must be an array');
  for (const item of items) {
    if (!isPlainObject(item)) throw new Error('proposal item must be an object');
    if (!PROPOSAL_OPS.includes(item.op)) throw new Error(`invalid proposal op ${String(item.op)}`);
    if (Array.isArray(item.targets) && item.targets.length > 0) {
      for (const t of item.targets) {
        if (!isPlainObject(t) || typeof t.group !== 'string' || !t.group || typeof t.target !== 'string' || !t.target) {
          throw new Error('proposal target entry requires group and target');
        }
      }
    } else {
      if (typeof item.group !== 'string' || !item.group) throw new Error('proposal group is required');
      if (typeof item.target !== 'string' || !item.target) throw new Error('proposal target is required');
    }
    if (item.status !== undefined && !RECORD_STATUSES.includes(item.status)) {
      throw new Error(`invalid proposal status ${String(item.status)} (expected ${RECORD_STATUSES.join('|')})`);
    }
  }
  return withProposalsLock(bank, () => {
    const file = proposalDayPath(day, bank);
    const fileExists = existsSync(file);
    const existing = fileExists ? readDayFile(file, day) : [];
    const byKey = new Map<string, any>();
    let nextNumber = 1;
    for (const p of existing) {
      if (p.decision?.status === 'waiting') {
        const first = p.targets?.[0] ?? {};
        byKey.set(itemDedupKey(p, first), p);
      }
      if (Number.isInteger(p.number) && p.number >= nextNumber) nextNumber = p.number + 1;
    }
    const priorByKey = new Map<string, { day: string; proposal: any }>();
    const otherDays = new Map<string, { day: string; file: string; proposals: any[]; dirty: boolean }>();
    for (const otherDay of listDayFiles(bank)) {
      if (otherDay === day) continue;
      const otherFile = proposalDayPath(otherDay, bank);
      if (!existsSync(otherFile)) continue;
      const otherProposals = readDayFile(otherFile, otherDay);
      const entry = { day: otherDay, file: otherFile, proposals: otherProposals, dirty: false };
      otherDays.set(otherDay, entry);
      for (const p of otherProposals) {
        if (p.decision?.status === 'waiting') {
          const first = p.targets?.[0] ?? {};
          const k = itemDedupKey(p, first);
          if (!priorByKey.has(k)) priorByKey.set(k, { day: otherDay, proposal: p });
        }
      }
    }
    let changed = false;
    const created: Array<{ day: string; number: number }> = [];
    const updated: Array<{ day: string; number: number }> = [];
    const seenUpdated = new Set<string>();

    for (const item of items) {
      const targetEntries = normalizeTargetEntries(item);
      const hits = [];
      for (const t of targetEntries) {
        hits.push(...secretHits(t.text), ...secretHits(t.before), ...secretHits(t.section ?? ''));
      }
      if (hits.length > 0) {
        const names = [...new Set(hits.map(h => h.name))];
        const first = targetEntries[0];
        console.error(`learn-proposals: skipped ${item.op} for ${first.group} (${first.target}): secret pattern ${names.join(', ')}`);
        continue;
      }
      const status = item.status ?? 'waiting';
      const primary = targetEntries[0];
      const key = itemDedupKey(item, primary);
      const incomingEvidenceIds = Array.isArray(item.evidenceIds) ? item.evidenceIds.filter(x => typeof x === 'string' && x) : [];
      const incomingNotChecked = Array.isArray(item.notChecked) ? item.notChecked.filter(x => typeof x === 'string' && x) : [];
      const incomingSources = Array.isArray(item.sources) ? item.sources : [];

      if (status === 'waiting') {
        const sameDayMatch = byKey.get(key);
        const priorMatch = sameDayMatch ? null : priorByKey.get(key);
        const match = sameDayMatch ?? priorMatch?.proposal;
        const matchDay = sameDayMatch ? day : priorMatch?.day;
        if (match && matchDay) {
          let recordChanged = false;
          for (const entry of targetEntries) {
            const dup = match.targets.some((t: Record<string, any>) => sameTargetEntry(t, entry));
            if (!dup) {
              match.targets.push(entry);
              recordChanged = true;
            }
          }
          if (incomingEvidenceIds.length) {
            const m = mergeUniqueStrings(match.evidenceIds, incomingEvidenceIds);
            if (m.changed) { match.evidenceIds = m.list; recordChanged = true; }
          }
          if (incomingNotChecked.length) {
            const m = mergeUniqueStrings(match.notChecked, incomingNotChecked);
            if (m.changed) { match.notChecked = m.list; recordChanged = true; }
          }
          if (incomingSources.length) {
            const m = mergeUniqueSources(match.sources, incomingSources);
            if (m.changed) { match.sources = m.list; recordChanged = true; }
          }
          if (recordChanged) {
            if (sameDayMatch) changed = true;
            else {
              const od = otherDays.get(matchDay);
              if (od) od.dirty = true;
            }
            const refKey = `${matchDay}#${match.number}`;
            if (!seenUpdated.has(refKey)) {
              seenUpdated.add(refKey);
              updated.push({ day: matchDay, number: match.number });
            }
          }
          continue;
        }
      }

      const record = {
        day,
        number: nextNumber++,
        op: item.op,
        targets: targetEntries,
        title: typeof item.title === 'string' ? item.title : null,
        situation: typeof item.situation === 'string' ? item.situation : null,
        rule: typeof item.rule === 'string' ? item.rule : null,
        reason: typeof item.reason === 'string' ? item.reason : null,
        recommendation: (item.recommendation === 'accept' || item.recommendation === 'reject') ? item.recommendation : null,
        ...(Array.isArray(item.answers) ? { answers: item.answers.slice(0, 4) } : {}),
        ...(incomingEvidenceIds.length ? { evidenceIds: mergeUniqueStrings([], incomingEvidenceIds).list } : {}),
        ...(incomingSources.length ? { sources: mergeUniqueSources([], incomingSources).list } : {}),
        ...(incomingNotChecked.length ? { notChecked: mergeUniqueStrings([], incomingNotChecked).list } : {}),
        ...(item.priorDecision && typeof item.priorDecision === 'object' ? { priorDecision: item.priorDecision } : {}),
        ...(item.reconsideration === true ? { reconsideration: true } : {}),
        ...(typeof item.guidePointer === 'string' && item.guidePointer.trim() ? { guidePointer: item.guidePointer.trim() } : {}),
        decision: { status, at: now },
      };
      existing.push(record);
      created.push({ day, number: record.number });
      if (status === 'waiting') byKey.set(key, record);
      changed = true;
    }
    for (const od of otherDays.values()) {
      if (!od.dirty) continue;
      writeDayFile(od.file, od.proposals);
      updateIndexForDay(od.day, od.proposals, bank);
    }
    if (!changed) return { proposals: existing, created, updated };
    writeDayFile(file, existing);
    updateIndexForDay(day, existing, bank);
    return { proposals: existing, created, updated };
  });
}

export function listAllProposals({ bank = bankDir() }: { bank?: string } = {}) {
  const out: Array<Record<string, any>> = [];
  for (const day of listDayFiles(bank)) {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) continue;
    for (const p of readDayFile(file, day)) out.push(p);
  }
  return out;
}

export function referencedEvidenceRefs(bank: string = bankDir()): Set<string> {
  const refs = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      if (EV_REF_RE.test(value)) refs.add(value);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (value && typeof value === 'object') { for (const item of Object.values(value)) visit(item); }
  };
  for (const p of listAllProposals({ bank })) visit(p);
  return refs;
}

/**
 * Resolves rule revision, scope, effective time, and prior decision strictly from explicit proposal history.
 * Returns `'unknown'` for missing history; never infers timing from file mtime, ingestion, or rule presence.
 */
export function resolveDecisionHistory(proposals: Array<Record<string, any>>, { target, text = '', before = '', incidentAt = null }: { target: string; text?: string; before?: string; incidentAt?: string | null } = { target: '' }) {
  const unknown = { ruleRevision: 'unknown', scope: 'unknown', effectiveAt: 'unknown', priorDecision: null };
  if (!Array.isArray(proposals) || !target) return unknown;
  const wantTarget = normTargetPath(target);
  const wantText = ruleKey(text);
  const wantBefore = ruleKey(before);
  const incidentMs = typeof incidentAt === 'string' && Number.isFinite(Date.parse(incidentAt))
    ? Date.parse(incidentAt)
    : null;

  const matches = [];
  for (const p of proposals) {
    if (!p || typeof p !== 'object') continue;
    const status = p.decision?.status;
    if (status !== 'accepted' && status !== 'rejected') continue;
    const decidedAt = typeof p.decision?.at === 'string' && Number.isFinite(Date.parse(p.decision.at))
      ? p.decision.at
      : null;
    if (!decidedAt) continue;
    if (incidentMs !== null && Date.parse(decidedAt) > incidentMs) continue;
    const targets = Array.isArray(p.targets) ? p.targets : [];
    const hit = targets.find(t => {
      if (!t || normTargetPath(t.target) !== wantTarget) return false;
      const tText = ruleKey(t.text);
      const tBefore = ruleKey(t.before);
      if (wantText && tText === wantText) return true;
      if (wantBefore && (tText === wantBefore || tBefore === wantBefore)) return true;
      if (!wantText && !wantBefore) return true;
      return false;
    });
    if (!hit) continue;
    matches.push({ proposal: p, hit, decidedAt, decidedMs: Date.parse(decidedAt) });
  }

  if (!matches.length) return unknown;
  matches.sort((a, b) => b.decidedMs - a.decidedMs || (Number(b.proposal.number) || 0) - (Number(a.proposal.number) || 0));
  const best = matches[0];
  const p = best.proposal;
  const scope = wantTarget === 'me.md' ? 'global' : (best.hit.group ? `group:${best.hit.group}` : 'unknown');
  return {
    ruleRevision: `${p.day}#${p.number}`,
    scope,
    effectiveAt: best.decidedAt,
    priorDecision: {
      day: p.day,
      number: p.number,
      status: p.decision.status,
      at: best.decidedAt,
      ...(typeof p.decision.reason === 'string' && p.decision.reason ? { reason: p.decision.reason } : {}),
    },
  };
}

const DEC_ID_RE = /^dec:(\d{4}-\d{2}-\d{2})#(\d+)$/;

function decisionRefsOf(proposal: Record<string, any>): Array<{ day: string; number: number }> {
  const refs: Array<{ day: string; number: number }> = [];
  const pd = proposal?.priorDecision;
  if (pd && typeof pd === 'object' && typeof pd.day === 'string' && Number.isInteger(pd.number)) {
    refs.push({ day: pd.day, number: pd.number });
  }
  for (const id of Array.isArray(proposal?.evidenceIds) ? proposal.evidenceIds : []) {
    if (typeof id !== 'string') continue;
    const m = DEC_ID_RE.exec(id);
    if (m) refs.push({ day: m[1], number: Number(m[2]) });
  }
  return refs;
}

function readProposalByNumber(day: string, number: number, bank: string): Record<string, any> | null {
  try {
    if (!DATE_RE.test(day)) return null;
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) return null;
    return readDayFile(file, day).find(p => Number(p.number) === number) ?? null;
  } catch {
    return null;
  }
}

function targetGroups(proposal: Record<string, any>): string[] {
  const out: string[] = [];
  for (const t of Array.isArray(proposal?.targets) ? proposal.targets : []) {
    const group = t && typeof t.group === 'string' ? t.group : '';
    if (group && group !== LEARN_DIR_NAME && !out.includes(group)) out.push(group);
  }
  return out;
}

function sameTimestamp(a: unknown, b: unknown): boolean {
  const x = typeof a === 'string' ? a.trim() : '';
  const y = typeof b === 'string' ? b.trim() : '';
  if (!x || !y) return false;
  if (x === y) return true;
  const mx = Date.parse(x);
  const my = Date.parse(y);
  return Number.isFinite(mx) && Number.isFinite(my) && mx === my;
}

function caseRuleAt(proposal: Record<string, any>, at: unknown, bank: string): string | null {
  if (typeof at !== 'string' || !at) return null;
  const targetKeys = new Set<string>();
  for (const t of Array.isArray(proposal?.targets) ? proposal.targets : []) {
    const k = ruleKey(t?.text || t?.before || '');
    if (k) targetKeys.add(k);
  }
  const allMatches = new Set<string>();
  const targetMatches = new Set<string>();
  for (const group of targetGroups(proposal)) {
    let rows: Array<{ rule: string; date: string }>;
    try {
      rows = readCases(group, bank);
    } catch {
      return null;
    }
    for (const row of rows) {
      const rule = String(row.rule ?? '').trim();
      if (!rule || !sameTimestamp(row.date, at)) continue;
      allMatches.add(rule);
      if (targetKeys.has(ruleKey(rule))) targetMatches.add(rule);
    }
  }
  if (targetMatches.size === 1) return [...targetMatches][0];
  if (targetMatches.size > 1) return null;
  return allMatches.size === 1 ? [...allMatches][0] : null;
}

function copyFoundFields(out: Record<string, any>, found: Record<string, any>) {
  const at = typeof found.decision?.at === 'string' ? found.decision.at : '';
  if (at) out.at = at;
  const rule = typeof found.rule === 'string' ? found.rule.trim() : '';
  if (rule && !out.rule) out.rule = rule;
  const reason = typeof found.decision?.reason === 'string' ? found.decision.reason : '';
  if (reason && !out.reason) out.reason = reason;
}

function resolveRefEntry(proposal: Record<string, any>, bank: string) {
  const refs = decisionRefsOf(proposal);
  if (!refs.length) return null;
  let fallback: Record<string, any> | null = null;
  for (const ref of refs) {
    const found = readProposalByNumber(ref.day, ref.number, bank);
    if (!found) continue;
    const status = typeof found.decision?.status === 'string' ? found.decision.status : 'unknown';
    const out: Record<string, any> = { day: ref.day, number: ref.number, status };
    copyFoundFields(out, found);
    if (status === 'rejected') return out;
    if (!fallback) fallback = out;
  }
  if (fallback) return fallback;
  const first = refs[0];
  return { day: first.day, number: first.number, status: 'unknown', unavailable: true };
}

export function resolvePriorDecision(proposal: Record<string, any>, { bank = bankDir() }: { bank?: string } = {}) {
  const pd = isPlainObject(proposal?.priorDecision) ? proposal.priorDecision : null;
  if (pd) {
    const out: Record<string, any> = { ...pd };
    let unavailable = false;
    if (typeof pd.day === 'string' && Number.isInteger(pd.number)) {
      const found = readProposalByNumber(pd.day, pd.number, bank);
      if (found) {
        const foundStatus = typeof found.decision?.status === 'string' ? found.decision.status : '';
        if (!pd.status || foundStatus === pd.status) {
          if (!out.status && foundStatus) out.status = foundStatus;
          copyFoundFields(out, found);
        } else {
          unavailable = true;
        }
      } else {
        unavailable = true;
      }
    } else if (pd.source === 'cases.jsonl') {
      const rule = caseRuleAt(proposal, pd.at, bank);
      if (rule) {
        if (!out.rule) out.rule = rule;
      } else {
        unavailable = true;
      }
    } else if (pd.status === 'rejected' || pd.status === 'accepted') {
      const ref = resolveRefEntry(proposal, bank);
      if (ref && ref.status === pd.status) {
        if (ref.at) out.at = ref.at;
        if (ref.rule && !out.rule) out.rule = ref.rule;
        if (ref.reason && !out.reason) out.reason = ref.reason;
      } else if (ref) {
        unavailable = true;
      }
    }
    if (unavailable) out.unavailable = true;
    return out;
  }
  return resolveRefEntry(proposal, bank);
}

export function orderDayProposals(day: string, { bank = bankDir() }: { bank?: string } = {}) {
  assertDay(day);
  return withProposalsLock(bank, () => {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) return [];
    const proposals = readDayFile(file, day);
    const pinned = [];
    const unpinned = [];
    for (const p of proposals) {
      if (isPinned(p)) pinned.push(p);
      else unpinned.push(p);
    }
    const nextNum = Math.max(0, ...pinned.map(p => (Number.isInteger(p.number) ? p.number : 0))) + 1;
    unpinned.sort((a, b) => {
      const meDiff = Number(isMeOnly(a)) - Number(isMeOnly(b));
      if (meDiff !== 0) return meDiff;
      return String(a.targets?.[0]?.group ?? '').localeCompare(String(b.targets?.[0]?.group ?? ''));
    });
    let changed = false;
    for (let i = 0; i < unpinned.length; i++) {
      const n = nextNum + i;
      if (unpinned[i].number !== n) {
        unpinned[i].number = n;
        changed = true;
      }
    }
    const ordered = [...pinned, ...unpinned];
    if (!changed && ordered.every((p, i) => p === proposals[i])) return proposals;
    writeDayFile(file, ordered);
    updateIndexForDay(day, ordered, bank);
    return ordered;
  });
}

export function explainProposals(day: string, entries: unknown[], { bank = bankDir() }: { bank?: string } = {}) {
  assertDay(day);
  if (!Array.isArray(entries)) throw new Error('explain entries must be an array');
  return withProposalsLock(bank, () => {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
    const proposals = readDayFile(file, day);
    const byNumber = new Map(proposals.map(p => [p.number, p]));
    for (const entry of entries) {
      if (!isPlainObject(entry)) throw new Error('explain entry must be an object');
      if (!Number.isInteger(entry.number) || !byNumber.has(entry.number)) {
        throw new Error(`unknown proposal number ${String(entry.number)} for day ${day}`);
      }
      for (const field of EXPLAIN_FIELDS) {
        if (typeof entry[field] !== 'string') {
          throw new Error(`proposal ${entry.number}: ${field} must be a string`);
        }
      }
    }
    for (const entry of entries) {
      if (!isPlainObject(entry)) throw new Error('explain entry must be an object');
      const target = byNumber.get(entry.number);
      if (!target) throw new Error(`unknown proposal number ${String(entry.number)} for day ${day}`);
      for (const field of EXPLAIN_FIELDS) target[field] = entry[field];
    }
    writeDayFile(file, proposals);
    return proposals;
  });
}
