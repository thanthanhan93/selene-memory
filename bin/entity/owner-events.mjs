import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from '../infra/fs.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';

export const OWNER_EVENT_VERSION = 1;

const EV_REF_RE = /^ev:([0-9a-f]{16})$/;

/** @param {string} sourceId */
export function evRefFor(sourceId) {
  const hash = createHash('sha256').update(String(sourceId)).digest('hex').slice(0, 16);
  return `ev:${hash}`;
}

/** @param {string} bank */
const evidenceDir = bank => join(cacheRoot(bank), 'owner-evidence');
/** @param {string} bank @param {string} hash */
const evidenceFile = (bank, hash) => join(evidenceDir(bank), `${hash}.json`);
/** @param {string} bank */
const eventsStatePath = bank => join(cacheRoot(bank), 'group-learn', 'events-state.json');

/**
 * @param {{
 *   source: 'claude' | 'opencode' | 'agy' | 'inbox',
 *   sourceEventId: string,
 *   batchId: string,
 *   provenance: 'owner' | 'machine' | 'unknown',
 *   provenanceReason: string,
 *   at?: string | null,
 *   session?: string | null,
 *   repo?: string | null,
 *   groups?: string[],
 *   hasReply?: boolean,
 *   groupState?: Record<string, string>,
 * }} input
 */
export function buildOwnerEvent({
  source,
  sourceEventId,
  batchId,
  provenance,
  provenanceReason,
  at = null,
  session = null,
  repo = null,
  groups = [],
  hasReply = false,
  groupState = {},
}) {
  const sess = typeof session === 'string' && session ? session : null;
  const sourceId = `${source}:${sess ?? 'unknown'}:${sourceEventId}`;
  return {
    version: OWNER_EVENT_VERSION,
    sourceId,
    source,
    sourceEventId,
    batchId,
    provenance,
    provenanceReason,
    at: typeof at === 'string' && at ? at : null,
    session: sess,
    repo: typeof repo === 'string' && repo ? repo : null,
    groups: [...new Set((groups ?? []).filter(g => typeof g === 'string' && g))].sort(),
    evidenceRef: evRefFor(sourceId),
    hasReply: Boolean(hasReply),
    groupState: groupState && typeof groupState === 'object' ? { ...groupState } : {},
  };
}

/**
 * @param {string} bank
 * @param {string} sourceId
 * @param {{
 *   msg?: string,
 *   before?: string,
 *   repo?: string | null,
 *   session?: string | null,
 *   at?: string | null,
 *   sourceEventId?: string | null,
 *   meta?: Record<string, unknown>,
 * }} payload
 */
export function storeEvidence(bank, sourceId, payload) {
  initCacheDir(bank);
  const evidenceRef = evRefFor(sourceId);
  const hash = evidenceRef.slice(3);
  const dir = evidenceDir(bank);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = {
    version: OWNER_EVENT_VERSION,
    sourceId,
    evidenceRef,
    msg: typeof payload?.msg === 'string' ? payload.msg : '',
    before: typeof payload?.before === 'string' ? payload.before : '',
    repo: typeof payload?.repo === 'string' && payload.repo ? payload.repo : null,
    session: typeof payload?.session === 'string' && payload.session ? payload.session : null,
    at: typeof payload?.at === 'string' && payload.at ? payload.at : null,
    sourceEventId: typeof payload?.sourceEventId === 'string' && payload.sourceEventId ? payload.sourceEventId : null,
    meta: payload?.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta) ? payload.meta : {},
  };
  const target = evidenceFile(bank, hash);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  return evidenceRef;
}

/** @param {string} bank @param {string} evidenceRef */
export function readEvidence(bank, evidenceRef) {
  const m = EV_REF_RE.exec(String(evidenceRef ?? ''));
  if (!m) return null;
  const target = evidenceFile(bank, m[1]);
  if (!existsSync(target)) return null;
  try {
    const data = JSON.parse(readFileSync(target, 'utf8'));
    if (!data || typeof data !== 'object' || data.version !== OWNER_EVENT_VERSION || data.evidenceRef !== evidenceRef) {
      return null;
    }
    return data;
  } catch (e) {
    console.error(`bank: owner evidence: ${evidenceRef}: ${/** @type {Error} */ (e).message}`);
    return null;
  }
}

/** @param {string} bank */
export function readEventsState(bank) {
  const target = eventsStatePath(bank);
  if (!existsSync(target)) return { version: OWNER_EVENT_VERSION, events: {} };
  try {
    const data = JSON.parse(readFileSync(target, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { version: OWNER_EVENT_VERSION, events: {} };
    }
    const events = data.events && typeof data.events === 'object' && !Array.isArray(data.events) ? data.events : {};
    return { version: OWNER_EVENT_VERSION, events };
  } catch (e) {
    console.error(`bank: group learn: events-state ${target}: ${/** @type {Error} */ (e).message}`);
    return { version: OWNER_EVENT_VERSION, events: {} };
  }
}

/** @param {string} bank @param {{ version: number, events: Record<string, any> }} state */
export function writeEventsState(bank, state) {
  initCacheDir(bank);
  writeAtomic(eventsStatePath(bank), JSON.stringify(state, null, 1) + '\n');
}

/**
 * @param {string} bank
 * @param {string} sourceId
 * @param {{
 *   evidenceRef?: string,
 *   group: string,
 *   state: 'pending' | 'scanned' | 'applied' | 'failed' | 'skipped',
 *   at?: string,
 *   errorCode?: string,
 * }} update
 */
export function updateEventGroupState(bank, sourceId, { evidenceRef, group, state, at, errorCode }) {
  const current = readEventsState(bank);
  const existing = current.events[sourceId];
  const entry = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? {
      evidenceRef: existing.evidenceRef ?? evidenceRef ?? evRefFor(sourceId),
      groups: existing.groups && typeof existing.groups === 'object' ? { ...existing.groups } : {},
    }
    : {
      evidenceRef: evidenceRef ?? evRefFor(sourceId),
      groups: {},
    };
  entry.groups[group] = {
    state,
    at: typeof at === 'string' && at ? at : new Date().toISOString(),
    ...(errorCode ? { errorCode: String(errorCode) } : {}),
  };
  current.events[sourceId] = entry;
  writeEventsState(bank, current);
  return entry;
}
