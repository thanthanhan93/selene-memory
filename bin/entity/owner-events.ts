// Owner events entity: the one owner of owner event records, evidence store and event state.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from '../infra/fs.ts';
import { cacheRoot, initCacheDir } from './cache.ts';

export const OWNER_EVENT_VERSION = 1;

const EV_REF_RE = /^ev:([0-9a-f]{16})$/;

export function evRefFor(sourceId: string) {
  const hash = createHash('sha256').update(String(sourceId)).digest('hex').slice(0, 16);
  return `ev:${hash}`;
}

const evidenceDir = (bank: string) => join(cacheRoot(bank), 'owner-evidence');
const evidenceFile = (bank: string, hash: string) => join(evidenceDir(bank), `${hash}.json`);
const eventsStatePath = (bank: string) => join(cacheRoot(bank), 'group-learn', 'events-state.json');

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
}: {
  source: 'claude' | 'opencode' | 'agy' | 'inbox';
  sourceEventId: string;
  batchId: string;
  provenance: 'owner' | 'machine' | 'unknown';
  provenanceReason: string;
  at?: string | null;
  session?: string | null;
  repo?: string | null;
  groups?: string[];
  hasReply?: boolean;
  groupState?: Record<string, string>;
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

export function storeEvidence(bank: string, sourceId: string, payload: {
  msg?: string;
  before?: string;
  repo?: string | null;
  session?: string | null;
  at?: string | null;
  sourceEventId?: string | null;
  meta?: Record<string, unknown>;
}) {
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
  writeAtomic(evidenceFile(bank, hash), JSON.stringify(record) + '\n', { mode: 0o600 });
  return evidenceRef;
}

export function readEvidence(bank: string, evidenceRef: string): Record<string, any> | null {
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
    console.error(`bank: owner evidence: ${evidenceRef}: ${(e as Error).message}`);
    return null;
  }
}

export function pruneUnusedEvidence(bank: string, { keepRefs, maxAgeMs, nowMs = Date.now() }: { keepRefs: Set<string>; maxAgeMs: number; nowMs?: number }): string[] {
  const dir = evidenceDir(bank);
  if (!existsSync(dir) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return [];
  const cutoff = nowMs - maxAgeMs;
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const m = /^([0-9a-f]{16})\.json$/.exec(name);
    if (!m) continue;
    const ref = `ev:${m[1]}`;
    if (keepRefs.has(ref)) continue;
    const file = join(dir, name);
    let st;
    try { st = statSync(file); }
    catch (e) { console.error(`bank: owner evidence: ${ref}: ${(e as Error).message}`); continue; }
    if (!st.isFile() || st.mtimeMs >= cutoff) continue;
    try { unlinkSync(file); removed.push(ref); }
    catch (e) { console.error(`bank: owner evidence: ${ref}: ${(e as Error).message}`); }
  }
  return removed;
}

export function readEventsState(bank: string): { version: number; events: Record<string, any> } {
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
    console.error(`bank: group learn: events-state ${target}: ${(e as Error).message}`);
    return { version: OWNER_EVENT_VERSION, events: {} };
  }
}

export function writeEventsState(bank: string, state: { version: number; events: Record<string, any> }) {
  initCacheDir(bank);
  writeAtomic(eventsStatePath(bank), JSON.stringify(state, null, 1) + '\n');
}

export function updateEventGroupState(bank: string, sourceId: string, { evidenceRef, group, state, at, eventAt, errorCode, repeatChecked }: {
  evidenceRef?: string;
  group: string;
  state: 'pending' | 'scanned' | 'applied' | 'failed' | 'skipped';
  at?: string;
  eventAt?: string;
  errorCode?: string;
  repeatChecked?: boolean;
}) {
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
  const prev = entry.groups[group];
  const checked = repeatChecked ?? (prev && typeof prev === 'object' && prev.repeatChecked === true);
  const eventTime = typeof eventAt === 'string' && eventAt
    ? eventAt
    : (prev && typeof prev === 'object' && typeof prev.eventAt === 'string' ? prev.eventAt : undefined);
  entry.groups[group] = {
    state,
    at: typeof at === 'string' && at ? at : new Date().toISOString(),
    ...(checked === true ? { repeatChecked: true } : {}),
    ...(eventTime ? { eventAt: eventTime } : {}),
    ...(errorCode ? { errorCode: String(errorCode) } : {}),
  };
  current.events[sourceId] = entry;
  writeEventsState(bank, current);
  return entry;
}
