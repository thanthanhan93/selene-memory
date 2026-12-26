// Learn proposals entity: the one owner of proposal day files, the learn index and proposal statuses.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { cfg } from '../infra/config.mjs';
import { writeAtomic } from '../infra/fs.mjs';
import { withLock } from '../infra/lock.mjs';
import { redact, secretHits } from '../infra/secrets.mjs';
import { DATE_RE } from '../infra/time.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';
import { groupsRoot } from './group-memory.mjs';
import { readEvidence } from './owner-events.mjs';

export const LEARN_DIR_NAME = 'learn';
export const PROPOSAL_STATUSES = ['waiting', 'accepted', 'rejected', 'failed'];
const PROPOSAL_OPS = ['add', 'edit', 'delete'];

const RECORD_STATUSES = ['waiting', 'accepted'];
const INDEX_VERSION = 2;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const EXPLAIN_FIELDS = ['title', 'situation', 'rule', 'reason', 'recommendation'];

export const learnProposalsDir = (bank = BANK) => join(groupsRoot(bank), LEARN_DIR_NAME);
export const proposalDayPath = (day, bank = BANK) => join(learnProposalsDir(bank), `${day}.jsonl`);
export const learnIndexPath = (bank = BANK) => join(cacheRoot(bank), 'learn-index.json');

/** @param {string} day */
function assertDay(day) {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw new Error(`invalid day ${String(day)} (expected YYYY-MM-DD)`);
  }
}

/** @param {string} text */
function normRuleText(text) {
  return String(text ?? '').trim().replace(/^-\s+/, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** @param {string} op @param {string} text @param {string} [before] */
export function ruleDedupKey(op, text, before = '') {
  if (op === 'edit') return `${op}\0${normRuleText(before)}\0${normRuleText(text)}`;
  if (op === 'delete') return `${op}\0${normRuleText(text || before)}`;
  return `${op}\0${normRuleText(text)}`;
}

/** @param {Record<string, any>} proposal @returns {string[]} */
function proposalTargets(proposal) {
  const out = new Set();
  if (Array.isArray(proposal.targets)) {
    for (const entry of proposal.targets) {
      if (entry && typeof entry.target === 'string' && entry.target) out.add(entry.target);
    }
  }
  return [...out];
}

/** @param {Record<string, any>} proposal */
function isPinned(proposal) {
  if (proposal.decision?.status !== 'waiting') return true;
  return EXPLAIN_FIELDS.some(f => proposal[f] !== null && proposal[f] !== undefined);
}

/** @param {Record<string, any>} proposal */
function isMeOnly(proposal) {
  return Array.isArray(proposal.targets) && proposal.targets.length > 0 && proposal.targets.every(t => t.target === 'me.md');
}

/** @param {string} day @param {string} bank */
function statDay(day, bank) {
  const s = statSync(proposalDayPath(day, bank));
  return { size: s.size, mtimeMs: s.mtimeMs };
}

/** @param {Record<string, any>} p */
const isFailedProposal = p => p.decision?.status === 'failed' || (p.decision?.status === 'waiting' && Boolean(p.decision?.reason));

/** @param {string} day @param {Array<Record<string, any>>} proposals @param {string} bank */
function indexDayEntry(day, proposals, bank) {
  const { size, mtimeMs } = statDay(day, bank);
  return {
    count: proposals.length,
    waiting: proposals.filter(p => p.decision?.status === 'waiting').length,
    failed: proposals.filter(isFailedProposal).length,
    size,
    mtimeMs,
  };
}

/** @param {Record<string, any>} byFile @param {string} day */
function clearDayFromByFile(byFile, day) {
  for (const [target, refs] of Object.entries(byFile)) {
    if (!Array.isArray(refs)) continue;
    const kept = refs.filter(r => r && r.day !== day);
    if (kept.length) byFile[target] = kept;
    else delete byFile[target];
  }
}

/** @param {Record<string, any>} byFile @param {string} day @param {Array<Record<string, any>>} proposals */
function addProposalsToByFile(byFile, day, proposals) {
  for (const p of proposals) {
    for (const target of proposalTargets(p)) {
      if (!Array.isArray(byFile[target])) byFile[target] = [];
      byFile[target].push({ day, number: p.number });
    }
  }
}

/** @param {string} bank @param {() => any} fn */
export function withProposalsLock(bank, fn) {
  initCacheDir(bank);
  return withLock(join(cacheRoot(bank), 'learn-proposals'), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: 'learn proposals',
  });
}

/** @param {string} file @param {string} day @returns {Array<Record<string, any>>} */
export function readDayFile(file, day) {
  const raw = readFileSync(file, 'utf8');
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let obj;
    try { obj = JSON.parse(s); }
    catch (e) { throw new Error(`groups/${LEARN_DIR_NAME}/${day}.jsonl:${i + 1}: invalid JSON: ${/** @type {Error} */ (e).message}`); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`groups/${LEARN_DIR_NAME}/${day}.jsonl:${i + 1}: expected JSON object`);
    }
    out.push(obj);
  }
  return out;
}

/** @param {string} file @param {Array<Record<string, any>>} proposals */
export function writeDayFile(file, proposals) {
  const content = proposals.length ? proposals.map(p => JSON.stringify(p)).join('\n') + '\n' : '';
  writeAtomic(file, content);
}

/** @param {string} bank @returns {string[]} */
function listDayFiles(bank) {
  const dir = learnProposalsDir(bank);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map(f => DAY_FILE_RE.exec(f)?.[1])
    .filter(/** @returns {d is string} */ (d) => Boolean(d))
    .sort();
}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** @param {string[]} a @param {string[]} b */
const sameStringList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** @param {string} bank @returns {Record<string, any> | null} */
function tryReadRawIndex(bank) {
  const file = learnIndexPath(bank);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || parsed.version !== INDEX_VERSION) return null;
    if (!isPlainObject(parsed.days) || !isPlainObject(parsed.byFile)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** @param {string} day @param {Array<Record<string, any>>} proposals @param {string} bank */
export function updateIndexForDay(day, proposals, bank) {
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

/** @param {string} day @param {{ bank?: string }} [opts] */
export function readDayProposals(day, { bank = BANK } = {}) {
  assertDay(day);
  const file = proposalDayPath(day, bank);
  if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
  return readDayFile(file, day);
}

/** @param {{ bank?: string }} [opts] */
export function rebuildLearnIndex({ bank = BANK } = {}) {
  /** @type {{ version: number, days: Record<string, { count: number, waiting: number, size: number, mtimeMs: number }>, byFile: Record<string, Array<{ day: string, number: number }>> }} */
  const idx = { version: INDEX_VERSION, days: {}, byFile: {} };
  for (const day of listDayFiles(bank)) {
    const proposals = readDayFile(proposalDayPath(day, bank), day);
    idx.days[day] = indexDayEntry(day, proposals, bank);
    addProposalsToByFile(idx.byFile, day, proposals);
  }
  initCacheDir(bank);
  writeAtomic(learnIndexPath(bank), JSON.stringify(idx) + '\n');
  return idx;
}

/** @param {{ bank?: string }} [opts] */
export function readLearnIndex({ bank = BANK } = {}) {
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
    if (cur && cur.size === st.size && cur.mtimeMs === st.mtimeMs) continue;
    const proposals = readDayFile(proposalDayPath(day, bank), day);
    clearDayFromByFile(idx.byFile, day);
    idx.days[day] = {
      count: proposals.length,
      waiting: proposals.filter(p => p.decision?.status === 'waiting').length,
      failed: proposals.filter(isFailedProposal).length,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
    addProposalsToByFile(idx.byFile, day, proposals);
    changed = true;
  }
  if (changed) {
    initCacheDir(bank);
    writeAtomic(learnIndexPath(bank), JSON.stringify(idx) + '\n');
  }
  return idx;
}

/** @param {{ bank?: string }} [opts] */
export function listProposalDays({ bank = BANK } = {}) {
  const idx = readLearnIndex({ bank });
  return Object.entries(idx.days)
    .map(([day, info]) => ({ day, count: Number(info?.count) || 0, waiting: Number(info?.waiting) || 0 }))
    .sort((a, b) => b.day.localeCompare(a.day));
}

/** @param {string} target @param {{ bank?: string }} [opts] */
export function listProposalsByFile(target, { bank = BANK } = {}) {
  if (typeof target !== 'string' || !target) throw new Error('target file is required');
  const idx = readLearnIndex({ bank });
  const refs = Array.isArray(idx.byFile[target]) ? idx.byFile[target] : [];
  /** @type {Map<string, Set<number>>} */
  const wantedByDay = new Map();
  for (const ref of refs) {
    if (!ref || typeof ref.day !== 'string' || !Number.isInteger(ref.number)) continue;
    let set = wantedByDay.get(ref.day);
    if (!set) { set = new Set(); wantedByDay.set(ref.day, set); }
    set.add(ref.number);
  }
  const out = [];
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

/** @param {Record<string, any>} proposal @param {string} [bank] */
export function hydrateProposal(proposal, bank = BANK) {
  if (!proposal || typeof proposal !== 'object') return proposal;
  const sources = Array.isArray(proposal.sources) ? proposal.sources : [];
  const rawEvRefs = [];
  const seenRefs = new Set();
  for (const s of sources) {
    if (typeof s?.evidenceRef === 'string' && EV_REF_RE.test(s.evidenceRef) && !seenRefs.has(s.evidenceRef)) {
      seenRefs.add(s.evidenceRef);
      rawEvRefs.push(s.evidenceRef);
    }
  }
  if (!rawEvRefs.length) {
    for (const id of proposal.evidenceIds ?? []) {
      if (typeof id === 'string' && EV_REF_RE.test(id) && !seenRefs.has(id)) {
        seenRefs.add(id);
        rawEvRefs.push(id);
      }
    }
  }
  if (!rawEvRefs.length) return proposal;

  /** @type {Map<string, Record<string, any>>} */
  const loaded = new Map();
  const missingEvidenceRefs = [];
  for (const ref of rawEvRefs) {
    const rec = readEvidence(bank, ref);
    if (rec) loaded.set(ref, rec);
    else missingEvidenceRefs.push(ref);
  }

  const hydratedSources = sources.map(s => {
    const ref = typeof s?.evidenceRef === 'string' ? s.evidenceRef : '';
    const rec = ref ? loaded.get(ref) : null;
    if (!rec) {
      if (ref && EV_REF_RE.test(ref)) return { ...s, missingEvidence: true };
      return s;
    }
    return {
      ...s,
      ownerWords: typeof s.ownerWords === 'string' && s.ownerWords ? s.ownerWords : String(rec.msg ?? ''),
      agentReply: typeof s.agentReply === 'string' && s.agentReply ? s.agentReply : String(rec.before ?? ''),
      ...(s.at ? {} : (rec.at ? { at: rec.at } : {})),
      ...(s.repo ? {} : (rec.repo ? { repo: rec.repo } : {})),
      ...(s.session ? {} : (rec.session ? { session: rec.session } : {})),
    };
  });

  const firstLoadedRef = rawEvRefs.find(ref => loaded.has(ref));
  const firstLoaded = firstLoadedRef ? loaded.get(firstLoadedRef) : null;
  const targets = Array.isArray(proposal.targets)
    ? proposal.targets.map(t => {
      const hasWords = typeof t.ownerWords === 'string' && t.ownerWords !== '';
      const hasReply = typeof t.agentReply === 'string' && t.agentReply !== '';
      if (hasWords && hasReply) return t;
      if (!firstLoaded) return t;
      return {
        ...t,
        ownerWords: hasWords ? t.ownerWords : String(firstLoaded.msg ?? ''),
        agentReply: hasReply ? t.agentReply : String(firstLoaded.before ?? ''),
      };
    })
    : proposal.targets;

  return {
    ...proposal,
    targets,
    ...(sources.length ? { sources: hydratedSources } : {}),
    ...(missingEvidenceRefs.length ? { missingEvidence: true, missingEvidenceRefs } : {}),
  };
}

/** @param {string} target */
function normTargetPath(target) {
  return String(target ?? '').trim();
}

/** @param {Record<string, any>} item */
function normalizeSourceEntry(item) {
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

/** @param {Record<string, any>} s */
function sourceKey(s) {
  if (s.sourceId) return `id:${s.sourceId}`;
  if (s.evidenceRef) return `ev:${s.evidenceRef}`;
  return `txt:${normRuleText(s.ownerWords)}:${s.at ?? ''}`;
}

/** @param {string[]} existing @param {string[]} incoming */
function mergeUniqueStrings(existing, incoming) {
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

/** @param {Array<Record<string, any>>} existing @param {Array<Record<string, any>>} incoming */
function mergeUniqueSources(existing, incoming) {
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

/** @param {Record<string, any>} item */
function normalizeTargetEntries(item) {
  if (Array.isArray(item.targets) && item.targets.length > 0) {
    return item.targets.map(t => ({
      group: String(t.group ?? item.group),
      target: String(t.target ?? ''),
      before: String(t.before ?? ''),
      text: String(t.text ?? ''),
      ownerWords: redact(String(t.ownerWords ?? item.ownerWords ?? '')),
      agentReply: redact(String(t.agentReply ?? item.agentReply ?? '')),
    }));
  }
  return [{
    group: String(item.group),
    target: String(item.target),
    before: String(item.before ?? ''),
    text: String(item.text ?? ''),
    ownerWords: redact(String(item.ownerWords ?? '')),
    agentReply: redact(String(item.agentReply ?? '')),
  }];
}

/** @param {string} target @param {string} [group] */
export function proposalScope(target, group) {
  const t = normTargetPath(target);
  if (t === 'me.md') return 'global';
  if (t) return t;
  return group ? `group:${group}` : 'unknown';
}

/** @param {Record<string, any>} item */
function itemDedupKey(item, primaryEntry) {
  const base = ruleDedupKey(item.op, primaryEntry.text, primaryEntry.before);
  const scope = proposalScope(primaryEntry.target, primaryEntry.group ?? item.group);
  const scoped = `${base}\0scope:${scope}`;
  if (typeof item.guidePointer === 'string' && item.guidePointer.trim()) {
    return `${scoped}\0ptr:${normRuleText(item.guidePointer)}`;
  }
  return scoped;
}

/** @param {string} day @param {Array<Record<string, any>>} items @param {{ bank?: string, now?: string }} [opts] */
export function recordProposalsWithRefs(day, items, { bank = BANK, now = new Date().toISOString() } = {}) {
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
    const byKey = new Map();
    let nextNumber = 1;
    for (const p of existing) {
      if (p.decision?.status === 'waiting') {
        const first = p.targets?.[0] ?? {};
        byKey.set(itemDedupKey(p, first), p);
      }
      if (Number.isInteger(p.number) && p.number >= nextNumber) nextNumber = p.number + 1;
    }
    /** @type {Map<string, { day: string, proposal: any }>} */
    const priorByKey = new Map();
    /** @type {Map<string, { day: string, file: string, proposals: any[], dirty: boolean }>} */
    const otherDays = new Map();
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
    /** @type {Array<{ day: string, number: number }>} */
    const created = [];
    /** @type {Array<{ day: string, number: number }>} */
    const updated = [];
    const seenUpdated = new Set();

    for (const item of items) {
      const targetEntries = normalizeTargetEntries(item);
      const hits = [];
      for (const t of targetEntries) {
        hits.push(...secretHits(t.text), ...secretHits(t.before));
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
            const dup = match.targets.some(t => t.group === entry.group && t.target === entry.target && t.before === entry.before && t.text === entry.text);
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

/** @param {string} day @param {Array<Record<string, any>>} items @param {{ bank?: string, now?: string }} [opts] */
export function recordProposals(day, items, opts = {}) {
  return recordProposalsWithRefs(day, items, opts).proposals;
}

/** @param {{ bank?: string }} [opts] */
export function listAllProposals({ bank = BANK } = {}) {
  const out = [];
  for (const day of listDayFiles(bank)) {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) continue;
    for (const p of readDayFile(file, day)) out.push(p);
  }
  return out;
}

/**
 * Resolves rule revision, scope, effective time, and prior decision strictly from explicit proposal history.
 * Returns `'unknown'` for missing history; never infers timing from file mtime, ingestion, or rule presence.
 * @param {Array<Record<string, any>>} proposals
 * @param {{ target: string, text?: string, before?: string, incidentAt?: string | null }} query
 */
export function resolveDecisionHistory(proposals, { target, text = '', before = '', incidentAt = null } = { target: '' }) {
  const unknown = { ruleRevision: 'unknown', scope: 'unknown', effectiveAt: 'unknown', priorDecision: null };
  if (!Array.isArray(proposals) || !target) return unknown;
  const wantTarget = normTargetPath(target);
  const wantText = normRuleText(text);
  const wantBefore = normRuleText(before);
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
      const tText = normRuleText(t.text);
      const tBefore = normRuleText(t.before);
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

/** @param {string} day @param {{ bank?: string }} [opts] */
export function orderDayProposals(day, { bank = BANK } = {}) {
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

/** @param {string} day @param {Array<Record<string, any>>} entries @param {{ bank?: string }} [opts] */
export function explainProposals(day, entries, { bank = BANK } = {}) {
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
      const target = byNumber.get(entry.number);
      for (const field of EXPLAIN_FIELDS) target[field] = entry[field];
    }
    writeDayFile(file, proposals);
    return proposals;
  });
}

/** @param {string} day @param {{ numbers: number[], status: string, reason?: string, at?: string }} opts @param {{ bank?: string }} [ctx] */
export function decideProposals(day, { numbers, status, reason, at = new Date().toISOString() }, { bank = BANK } = {}) {
  assertDay(day);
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
  return withProposalsLock(bank, () => {
    const file = proposalDayPath(day, bank);
    if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
    const proposals = readDayFile(file, day);
    const byNumber = new Map(proposals.map(p => [p.number, p]));
    for (const n of numbers) {
      if (!byNumber.has(n)) throw new Error(`unknown proposal number ${n} for day ${day}`);
    }
    const decision = { status, at, ...(reason ? { reason } : {}) };
    for (const n of numbers) byNumber.get(n).decision = decision;
    writeDayFile(file, proposals);
    updateIndexForDay(day, proposals, bank);
    return proposals;
  });
}
