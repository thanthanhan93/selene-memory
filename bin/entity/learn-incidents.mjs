// Learn incidents entity: the one owner of correction incident records, classification and reads.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cfg } from '../infra/config.mjs';
import { writeAtomic } from '../infra/fs.mjs';
import { withLock } from '../infra/lock.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';

export const INCIDENT_VERSION = 1;
export const INCIDENT_KINDS = ['correction', 'reminder', 'ambiguous', 'other'];
export const INCIDENT_CAUSES = ['violation', 'unknown', 'not_applicable'];

/** @param {string} bank */
export const incidentsPath = bank => join(cacheRoot(bank), 'group-learn', 'incidents.jsonl');
/** @param {string} bank */
const incidentsLockDir = bank => join(cacheRoot(bank), 'learn-incidents');

/** @param {unknown} v @returns {number | null} */
function parseStrictIsoMs(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compares original event timestamp to rejection timestamp strictly.
 * Never substitutes ingestion time.
 * @param {unknown} eventAt
 * @param {unknown} rejectionAt
 * @returns {'after' | 'before_or_equal' | 'unknown'}
 */
export function compareEventToRejection(eventAt, rejectionAt) {
  const eventMs = parseStrictIsoMs(eventAt);
  const rejectionMs = parseStrictIsoMs(rejectionAt);
  if (eventMs === null || rejectionMs === null) return 'unknown';
  return eventMs > rejectionMs ? 'after' : 'before_or_equal';
}

/** @param {string} lessonKey @param {string} sourceRef */
function computeIncidentKey(lessonKey, sourceRef) {
  const digest = createHash('sha256').update(`${lessonKey}\0${sourceRef}`).digest('hex').slice(0, 24);
  return `inc:${digest}`;
}

/**
 * Classifies whether a candidate event qualifies as a durable correction incident.
 * Eligible only for explicit corrections on accepted lessons strictly after `history.effectiveAt`.
 * @param {{
 *   lessonKey: string,
 *   group: string,
 *   target: string,
 *   sourceId?: string | null,
 *   evidenceRef?: string | null,
 *   eventAt?: string | null,
 *   kind?: string,
 *   cause?: string,
 *   history?: { ruleRevision?: string, scope?: string, effectiveAt?: string, priorDecision?: { status?: string, at?: string, day?: string, number?: number, reason?: string } | null } | null,
 *   recordedAt?: string | null,
 * }} input
 */
export function classifyCorrectionIncident({
  lessonKey,
  group,
  target,
  sourceId = null,
  evidenceRef = null,
  eventAt = null,
  kind = 'other',
  cause = 'unknown',
  history = null,
  recordedAt = null,
}) {
  if (kind !== 'correction') {
    return { eligible: false, reason: `kind_${INCIDENT_KINDS.includes(kind) ? kind : 'other'}` };
  }
  if (history?.priorDecision?.status !== 'accepted') {
    return { eligible: false, reason: 'lesson_not_accepted' };
  }
  const effectiveMs = parseStrictIsoMs(history.effectiveAt);
  if (effectiveMs === null) {
    return { eligible: false, reason: 'missing_effective_at' };
  }
  const eventMs = parseStrictIsoMs(eventAt);
  if (eventMs === null) {
    return { eligible: false, reason: 'missing_event_at' };
  }
  if (!(effectiveMs < eventMs)) {
    return { eligible: false, reason: 'event_not_after_effective_at' };
  }
  const sourceRef = (typeof sourceId === 'string' && sourceId) || (typeof evidenceRef === 'string' && evidenceRef) || '';
  if (!sourceRef) {
    return { eligible: false, reason: 'missing_source_ref' };
  }
  const resolvedCause = INCIDENT_CAUSES.includes(cause) ? cause : 'unknown';
  const violationConfirmed = resolvedCause === 'violation';
  const record = {
    version: INCIDENT_VERSION,
    incidentKey: computeIncidentKey(String(lessonKey ?? ''), sourceRef),
    lessonKey: String(lessonKey ?? ''),
    group: String(group ?? ''),
    target: String(target ?? ''),
    ruleRevision: typeof history.ruleRevision === 'string' ? history.ruleRevision : 'unknown',
    scope: typeof history.scope === 'string' ? history.scope : 'unknown',
    effectiveAt: /** @type {string} */ (history.effectiveAt),
    eventAt: /** @type {string} */ (eventAt),
    recordedAt: parseStrictIsoMs(recordedAt) !== null ? /** @type {string} */ (recordedAt) : null,
    kind: 'correction',
    cause: resolvedCause,
    violationConfirmed,
    ...(typeof sourceId === 'string' && sourceId ? { sourceId } : {}),
    ...(typeof evidenceRef === 'string' && evidenceRef ? { evidenceRef } : {}),
  };
  return { eligible: true, record };
}

/** @param {string} bank @param {Array<Record<string, any>>} records */
function writeIncidentsFile(bank, records) {
  const target = incidentsPath(bank);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const content = records.length ? records.map(r => JSON.stringify(r)).join('\n') + '\n' : '';
  writeAtomic(target, content, { mode: 0o600 });
}

/** @param {string} bank @param {{ group?: string, sinceMs?: number, untilMs?: number }} [opts] */
export function readIncidents(bank, { group, sinceMs, untilMs } = {}) {
  const target = incidentsPath(bank);
  if (!existsSync(target)) return [];
  const out = [];
  const raw = readFileSync(target, 'utf8');
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); }
    catch (e) {
      console.error(`bank: group learn: incidents ${target}: ${/** @type {Error} */ (e).message}`);
      continue;
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    if (group && rec.group !== group) continue;
    if (sinceMs !== undefined || untilMs !== undefined) {
      const eventMs = parseStrictIsoMs(rec.eventAt);
      if (eventMs === null) continue;
      if (sinceMs !== undefined && eventMs < sinceMs) continue;
      if (untilMs !== undefined && eventMs > untilMs) continue;
    }
    out.push(rec);
  }
  return out;
}

/** @param {string} bank @param {Record<string, any>} record */
export function recordCorrectionIncident(bank, record) {
  if (!record || typeof record !== 'object' || typeof record.incidentKey !== 'string' || !record.incidentKey) {
    throw new Error('incident record requires incidentKey');
  }
  initCacheDir(bank);
  return withLock(incidentsLockDir(bank), () => {
    const existing = readIncidents(bank);
    const match = existing.find(r => r.incidentKey === record.incidentKey);
    if (match) return { recorded: false, duplicate: true, record: match };
    existing.push(record);
    writeIncidentsFile(bank, existing);
    return { recorded: true, duplicate: false, record };
  }, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: 'learn incidents',
  });
}

/** @param {Array<Record<string, any>>} incidents */
export function summarizeIncidents(incidents) {
  let corrections = 0;
  let confirmedViolations = 0;
  let unresolvedCauses = 0;
  /** @type {Record<string, { lessonKey: string, target: string, ruleRevision: string, scope: string, corrections: number, confirmedViolations: number, unresolvedCauses: number, latestEventAt: string | null }>} */
  const byLesson = {};
  for (const inc of incidents ?? []) {
    if (!inc || typeof inc !== 'object') continue;
    if (inc.kind !== 'correction') continue;
    corrections++;
    if (inc.violationConfirmed === true) confirmedViolations++;
    else unresolvedCauses++;
    const key = typeof inc.lessonKey === 'string' && inc.lessonKey ? inc.lessonKey : 'unknown';
    const cur = byLesson[key] ?? {
      lessonKey: key,
      target: typeof inc.target === 'string' ? inc.target : 'unknown',
      ruleRevision: typeof inc.ruleRevision === 'string' ? inc.ruleRevision : 'unknown',
      scope: typeof inc.scope === 'string' ? inc.scope : 'unknown',
      corrections: 0,
      confirmedViolations: 0,
      unresolvedCauses: 0,
      latestEventAt: null,
    };
    cur.corrections++;
    if (inc.violationConfirmed === true) cur.confirmedViolations++;
    else cur.unresolvedCauses++;
    const evMs = parseStrictIsoMs(inc.eventAt);
    const curMs = parseStrictIsoMs(cur.latestEventAt);
    if (evMs !== null && (curMs === null || evMs > curMs)) cur.latestEventAt = inc.eventAt;
    byLesson[key] = cur;
  }
  return { corrections, confirmedViolations, unresolvedCauses, byLesson };
}
