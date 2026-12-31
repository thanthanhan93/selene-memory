// Worker state: derives Orca worker states and flags from ledger rows, backlog items and Orca.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { writeAtomic } from '../../infra/fs.ts';
import { orcaJsonAsync } from '../../infra/orca.ts';
import { DATE_RE } from '../../infra/time.ts';
import { cacheRoot, initCacheDir } from '../../entity/cache.ts';
import { items as readBacklogItems, claimedBy, worktreeBranch } from '../../entity/backlog.ts';
import { readActions } from '../../entity/action-ledger.ts';

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'stopped']);
const SHOW_CACHE_FILE = 'orca-worker-show.json';

type ShowInfo = { depth: number; creatorDispatchId: string | null; followUpOf?: string | null; dispatchedAt: string | null };
type LeadState = { state: string; liveness: string; children: Array<{ kind: 'orca' | 'subagent'; state: string; liveness: string }> };
type WorkerSummary = { leads?: Array<{ state?: string; liveness?: string; children?: Array<{ kind?: string; state?: string; liveness?: string }> }> };
type ItemLike = { id: string; checkout: string; owner: string; status: string };
type LedgerRow = { t: string; action: string; cli: string; actor: string; meta?: Record<string, unknown> };
type OrcaWorker = { dispatchId: string; state: string; liveness: string; workspace: string | null; terminal: string | null };
type WorkerEntry = OrcaWorker & { worktree: string; itemId: string; _candidate: boolean };
type WorkerRecord = { w: WorkerEntry; show: ShowInfo };
type OrcaWorkerPage = { workers: unknown[]; nextCursor: string | null };
const showMemCache: Map<string, ShowInfo> = new Map();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function parseShowInfo(value: unknown): ShowInfo | null {
  if (!isRecord(value)) return null;
  if (typeof value.depth !== 'number') return null;
  if (!isStringOrNull(value.creatorDispatchId) || !isStringOrNull(value.followUpOf) || !isStringOrNull(value.dispatchedAt)) return null;
  return { depth: value.depth, creatorDispatchId: value.creatorDispatchId, followUpOf: value.followUpOf, dispatchedAt: value.dispatchedAt };
}

function parseDispatchShow(res: unknown): ShowInfo | null {
  if (!isRecord(res)) return null;
  const d = res.dispatch;
  if (!isRecord(d)) return null;
  return parseShowInfo({
    depth: d.depth,
    creatorDispatchId: d.creatorDispatchId ?? null,
    followUpOf: d.followUpOf ?? null,
    dispatchedAt: d.dispatchedAt ?? null,
  });
}

function parseWorker(value: unknown): OrcaWorker | null {
  if (!isRecord(value)) return null;
  if (typeof value.dispatchId !== 'string' || !value.dispatchId) return null;
  return {
    dispatchId: value.dispatchId,
    state: typeof value.state === 'string' ? value.state : '',
    liveness: typeof value.liveness === 'string' ? value.liveness : '',
    workspace: typeof value.workspace === 'string' ? value.workspace : null,
    terminal: typeof value.terminal === 'string' ? value.terminal : null,
  };
}

function parseWorkerPage(value: unknown): OrcaWorkerPage | null {
  if (!isRecord(value) || !Array.isArray(value.workers)) return null;
  return {
    workers: value.workers,
    nextCursor: typeof value.nextCursor === 'string' && value.nextCursor ? value.nextCursor : null,
  };
}

function readShowDiskCache(bank: string): Record<string, ShowInfo> {
  const f = join(cacheRoot(bank), SHOW_CACHE_FILE);
  const out: Record<string, ShowInfo> = {};
  try {
    const v: unknown = JSON.parse(readFileSync(f, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [key, value] of Object.entries(v)) {
        const info = parseShowInfo(value);
        if (info) out[key] = info;
      }
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code !== 'ENOENT') console.error(`bank: ${f}: ${err.message}`);
  }
  return out;
}

function writeShowDiskCache(bank: string, obj: Record<string, ShowInfo>) {
  initCacheDir(bank);
  writeAtomic(join(cacheRoot(bank), SHOW_CACHE_FILE), JSON.stringify(obj, null, 1) + '\n');
}

function stripWorkspacePrefix(workspace?: string | null): string {
  if (!workspace) return '';
  const idx = workspace.indexOf('::');
  return idx >= 0 ? workspace.slice(idx + 2) : workspace;
}

function parseTimestampMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const s = String(ts).trim();
  const isSqliteUtc = s.length === 19 && DATE_RE.test(s.slice(0, 10)) && /^ \d{2}:\d{2}:\d{2}$/.test(s.slice(10));
  const normalized = isSqliteUtc ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

type SessionNode = {
  dispatchId: string;
  state: string;
  liveness: string;
  _depth: number;
  _itemId: string;
  _creatorRootId: string | null;
};

async function listAllWorkers(orca: (args: string[]) => Promise<unknown>, isOpenWorker: (w: OrcaWorker) => boolean, stopPages: number): Promise<OrcaWorker[] | null> {
  const out: OrcaWorker[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pagesWithoutOpen = 0;
  for (;;) {
    const args: string[] = cursor ? ['orchestration', 'worker-list', '--cursor', cursor] : ['orchestration', 'worker-list'];
    const page = parseWorkerPage(await orca(args));
    if (!page) {
      if (!cursor) return null;
      break;
    }
    let pageHasOpen = false;
    for (const raw of page.workers) {
      const w = parseWorker(raw);
      if (!w || seenIds.has(w.dispatchId)) continue;
      seenIds.add(w.dispatchId);
      out.push(w);
      if (isOpenWorker(w)) pageHasOpen = true;
    }
    pagesWithoutOpen = pageHasOpen ? 0 : pagesWithoutOpen + 1;
    if (pagesWithoutOpen >= stopPages) break;
    const next = page.nextCursor;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return out;
}

function foldFollowUpChains(records: WorkerRecord[], metaByDispatch: Map<string, { t: string; terminal: string }>): { sessions: Map<string, SessionNode>; rootByMember: Map<string, string> } {
  const byId = new Map(records.map(r => [r.w.dispatchId, r]));
  const chainRootOf = (id: string): string => {
    let cur = id;
    const seen = new Set([cur]);
    for (;;) {
      const parent = byId.get(cur)?.show.followUpOf;
      if (!parent || !byId.has(parent) || seen.has(parent)) return cur;
      seen.add(parent);
      cur = parent;
    }
  };

  const rootByMember = new Map<string, string>();
  const chains = new Map<string, WorkerRecord[]>();
  for (const rec of records) {
    const rootId = chainRootOf(rec.w.dispatchId);
    rootByMember.set(rec.w.dispatchId, rootId);
    let list = chains.get(rootId);
    if (!list) chains.set(rootId, list = []);
    list.push(rec);
  }

  const sessions = new Map<string, SessionNode>();
  for (const [rootId, members] of chains) {
    members.sort((a, b) => {
      if (a.w.dispatchId === rootId) return -1;
      if (b.w.dispatchId === rootId) return 1;
      const am = parseTimestampMs(a.show.dispatchedAt) ?? parseTimestampMs(metaByDispatch.get(a.w.dispatchId)?.t) ?? Number.MAX_SAFE_INTEGER;
      const bm = parseTimestampMs(b.show.dispatchedAt) ?? parseTimestampMs(metaByDispatch.get(b.w.dispatchId)?.t) ?? Number.MAX_SAFE_INTEGER;
      return am - bm || a.w.dispatchId.localeCompare(b.w.dispatchId);
    });
    const root = members[0];
    const latest = members[members.length - 1];
    const creatorRaw = root.show.creatorDispatchId ?? null;
    sessions.set(rootId, {
      dispatchId: rootId,
      state: latest.w.state,
      liveness: latest.w.liveness,
      _depth: root.show.depth,
      _itemId: root.w.itemId,
      _creatorRootId: creatorRaw ? (rootByMember.get(creatorRaw) || creatorRaw) : null,
    });
  }
  return { sessions, rootByMember };
}

export async function workerStates(proj: string, { bank = bankDir(), orca = orcaJsonAsync, items }: { bank?: string; orca?: (args: string[]) => Promise<unknown>; items?: ItemLike[] } = {}) {
  const itemList = items ?? readBacklogItems(proj, { states: false });
  const byCheckout = new Map<string, string>();
  const byOwner = new Map<string, string>();
  const statusById = new Map<string, string>();
  for (const it of itemList) {
    if (it.checkout) byCheckout.set(it.checkout, it.id);
    if (it.owner) byOwner.set(it.owner, it.id);
    statusById.set(it.id, it.status);
  }

  const resolveItemId = (worktree: string): string => {
    if (!worktree) return '';
    const branch = worktreeBranch(worktree);
    if (branch) return byOwner.get(branch) || claimedBy(proj, branch, bank) || '';
    return byCheckout.get(worktree) || '';
  };

  const belongsToOpenItem = (w: OrcaWorker) => {
    const status = statusById.get(resolveItemId(stripWorkspacePrefix(w.workspace)));
    return status === 'running' || status === 'review';
  };

  const rawWorkers = await listAllWorkers(orca, belongsToOpenItem, cfg('backlog.worker_list_stop_pages_count'));
  if (!rawWorkers) return null;

  const owners = [...byOwner.keys()];
  const workers: WorkerEntry[] = [];
  for (const w of rawWorkers) {
    const worktree = stripWorkspacePrefix(w.workspace);
    const branch = worktree ? worktreeBranch(worktree) : '';
    const itemId = resolveItemId(worktree);
    const isSibling = Boolean(branch && owners.some(o => branch.startsWith(`${o}-`)));
    workers.push({ ...w, worktree, itemId, _candidate: Boolean(itemId || !TERMINAL_STATES.has(w.state) || isSibling) });
  }
  if (!workers.some(w => w.itemId)) return new Map();

  let diskCache: Record<string, ShowInfo> | null = null;
  let diskDirty = false;

  const fetchShow = async (w: OrcaWorker): Promise<ShowInfo | null> => {
    const terminal = TERMINAL_STATES.has(w.state);
    const memKey = `${bank}\0${w.dispatchId}`;
    if (terminal) {
      const mem = showMemCache.get(memKey);
      if (mem) return mem;
      if (!diskCache) diskCache = readShowDiskCache(bank);
      const cached = diskCache[w.dispatchId];
      if (cached) {
        showMemCache.set(memKey, cached);
        return cached;
      }
    }
    const info = parseDispatchShow(await orca(['orchestration', 'worker-show', '--dispatch', w.dispatchId, '--full']));
    if (!info) return null;
    if (terminal) {
      showMemCache.set(memKey, info);
      if (!diskCache) diskCache = readShowDiskCache(bank);
      diskCache[w.dispatchId] = info;
      diskDirty = true;
    }
    return info;
  };

  const metaByDispatch = new Map<string, { t: string; terminal: string }>();
  const subagentDispatches: LedgerRow[] = [];
  const subagentDones: LedgerRow[] = [];
  for (const row of readActions({ project: proj, bank })) {
    const dispatchId = row.meta?.dispatch_id;
    if (row.action === 'dispatch' && typeof dispatchId === 'string' && dispatchId) {
      metaByDispatch.set(dispatchId, {
        t: String(row.t || ''),
        terminal: String(row.meta?.terminal || ''),
      });
    } else if (row.meta?.via === 'subagent') {
      if (row.action === 'dispatch') subagentDispatches.push(row);
      else if (row.action === 'unit:done') subagentDones.push(row);
    }
  }

  const records: WorkerRecord[] = [];
  for (const w of workers) {
    if (!w._candidate) continue;
    const show = await fetchShow(w);
    if (show) records.push({ w, show });
  }
  if (diskDirty && diskCache) writeShowDiskCache(bank, diskCache);

  const { sessions, rootByMember } = foldFollowUpChains(records, metaByDispatch);
  const out = new Map<string, { leads: LeadState[] }>();
  const leadsById = new Map<string, LeadState>();

  for (const session of sessions.values()) {
    if (session._depth === 1 && session._itemId) {
      const lead: LeadState = { state: session.state, liveness: session.liveness, children: [] };
      leadsById.set(session.dispatchId, lead);
      let entry = out.get(session._itemId);
      if (!entry) out.set(session._itemId, entry = { leads: [] });
      entry.leads.push(lead);
    }
  }

  const boxLeadOf = (session: SessionNode): LeadState | null => {
    let cur = session._creatorRootId;
    const seen = new Set([session.dispatchId]);
    while (cur && !seen.has(cur)) {
      if (leadsById.has(cur)) return leadsById.get(cur) ?? null;
      seen.add(cur);
      cur = sessions.get(cur)?._creatorRootId ?? null;
    }
    return null;
  };

  for (const session of sessions.values()) {
    if (session._depth <= 1) continue;
    const lead = boxLeadOf(session);
    if (lead) lead.children.push({ kind: 'orca', state: session.state, liveness: session.liveness });
  }

  const leadByTerminal = new Map<string, LeadState>();
  for (const { w } of records) {
    const rootId = rootByMember.get(w.dispatchId) || w.dispatchId;
    const lead = leadsById.get(rootId);
    if (!lead) continue;
    const meta = metaByDispatch.get(w.dispatchId);
    const term = (typeof w.terminal === 'string' && w.terminal) || meta?.terminal || '';
    if (term && !leadByTerminal.has(term)) leadByTerminal.set(term, lead);
  }

  const subagentRuns: Array<{ disp: LedgerRow; done: LedgerRow | null }> = [];
  const runIdxByChild = new Map<string, number>();
  for (const disp of subagentDispatches) {
    const cs = typeof disp.meta?.child_session === 'string' ? disp.meta.child_session : '';
    if (cs) {
      const existingIdx = runIdxByChild.get(cs);
      if (existingIdx !== undefined) {
        subagentRuns[existingIdx].disp = disp;
        continue;
      }
      runIdxByChild.set(cs, subagentRuns.length);
    }
    subagentRuns.push({ disp, done: null });
  }
  for (const done of subagentDones) {
    const cs = typeof done.meta?.child_session === 'string' ? done.meta.child_session : '';
    let match: { disp: LedgerRow; done: LedgerRow | null } | undefined;
    if (cs) {
      for (let i = subagentRuns.length - 1; i >= 0; i--) {
        const r = subagentRuns[i];
        if (!r.done && r.disp.meta?.child_session === cs) { match = r; break; }
      }
    }
    if (!match && done.actor && done.actor !== '?') {
      for (let i = subagentRuns.length - 1; i >= 0; i--) {
        const r = subagentRuns[i];
        if (!r.done && !r.disp.meta?.child_session && r.disp.cli === done.cli && r.disp.actor === done.actor) { match = r; break; }
      }
    }
    if (match) match.done = done;
  }

  for (const { disp, done } of subagentRuns) {
    const actor = disp.actor && disp.actor !== '?' ? String(disp.actor) : '';
    const lead = actor ? (leadByTerminal.get(actor) || null) : null;
    if (!lead) continue;
    const leadLive = !TERMINAL_STATES.has(lead.state) && lead.liveness === 'live';
    if (done) {
      const doneStatus = String(done.meta?.status || 'stopped');
      lead.children.push({ kind: 'subagent', state: doneStatus === 'failed' ? 'failed' : 'succeeded', liveness: 'dead' });
    } else if (leadLive) {
      lead.children.push({ kind: 'subagent', state: 'running', liveness: 'live' });
    } else {
      lead.children.push({ kind: 'subagent', state: 'stopped', liveness: 'dead' });
    }
  }

  return out;
}

export function workerFlags(summary: WorkerSummary | null | undefined, status: string): string[] {
  if (status !== 'running' || !summary) return [];
  const leads = summary.leads || [];
  const flags: string[] = [];
  const anyLeadLive = leads.some(l => l.liveness === 'live');
  if (!anyLeadLive && leads.some(l => l.state === 'stopped' || l.state === 'failed')) flags.push('lead stopped');
  let deadChildren = 0;
  let anyLive = false;
  for (const l of leads) {
    if (l.liveness === 'live') anyLive = true;
    for (const c of l.children || []) {
      if (c.liveness === 'live') anyLive = true;
      if (c.kind === 'orca' && (c.state === 'failed' || c.state === 'stopped')) deadChildren++;
    }
  }
  if (deadChildren > 0) flags.push(`${deadChildren} worker dead`);
  if (!anyLive) flags.push('no live worker');
  return flags;
}
