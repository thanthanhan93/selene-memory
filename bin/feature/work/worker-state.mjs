import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { orcaJsonAsync } from '../../infra/orca.mjs';
import { DATE_RE } from '../../infra/time.mjs';
import { cacheRoot, initCacheDir } from '../../entity/cache.mjs';
import { items as readBacklogItems, claimedBy, worktreeBranch } from '../../entity/backlog.mjs';
import { readActions } from '../../entity/action-ledger.mjs';
import { isRefinableRole, roleFromSpec } from './ledger-hook.mjs';

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'stopped']);
const SHOW_CACHE_FILE = 'orca-worker-show.json';

/** @typedef {{ depth: number, creatorDispatchId: string | null, retryOfDispatchId: string | null, followUpOf?: string | null, dispatchedAt: string | null, completedAt: string | null, cli: string, model: string, role: string, lastProgressAt?: number | null }} ShowInfo */
/** Role by Orca task id: a task spec never changes, so a resolved role is kept for the process.
 * @type {Map<string, string>} */
const roleByTask = new Map();
/** @type {Map<string, ShowInfo>} */
const showMemCache = new Map();

/** A ledger value counts only when set: the ledger writes `?` for an unknown role or cli.
 * @param {string | undefined} v */
const known = v => (v && v !== '?' ? v : '');

/** @param {string} bank @returns {Record<string, ShowInfo>} */
function readShowDiskCache(bank) {
  const f = join(cacheRoot(bank), SHOW_CACHE_FILE);
  let out = {};
  try {
    const v = JSON.parse(readFileSync(f, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) out = v;
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err?.code !== 'ENOENT') console.error(`bank: ${f}: ${err.message}`);
  }
  return out;
}

/** @param {string} bank @param {Record<string, ShowInfo>} obj */
function writeShowDiskCache(bank, obj) {
  initCacheDir(bank);
  const f = join(cacheRoot(bank), SHOW_CACHE_FILE);
  const tmp = `${f}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 1) + '\n');
  renameSync(tmp, f);
}

/** @param {string} [workspace] */
function stripWorkspacePrefix(workspace) {
  if (!workspace) return '';
  const idx = workspace.indexOf('::');
  return idx >= 0 ? workspace.slice(idx + 2) : workspace;
}

/** @param {string | null | undefined} ts @returns {number | null} */
function parseTimestampMs(ts) {
  if (!ts) return null;
  const s = String(ts).trim();
  const isSqliteUtc = s.length === 19 && DATE_RE.test(s.slice(0, 10)) && /^ \d{2}:\d{2}:\d{2}$/.test(s.slice(10));
  const normalized = isSqliteUtc ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

/** @param {string} [model] */
export function shortenModel(model = '') {
  if (!model) return '';
  return String(model)
    .replace(/^gemini-[\d.]+-/, '')
    .replace(/^claude-/, '')
    .replace(/-medium$/, '-med');
}

/**
 * @typedef {{
 *   dispatchId: string,
 *   cli: string,
 *   role: string,
 *   state: string,
 *   liveness: string,
 *   worktree: string,
 *   model: string,
 *   modelShort: string,
 *   startedAt: string,
 *   completedAt: string | null,
 *   lastProgressAt: number | null,
 *   runMs: number | null,
 *   retryOfDispatchId: string | null,
 *   followUpOf: string | null,
 *   followUps: number,
 *   _startMs: number | null,
 *   _depth: number,
 *   _itemId: string,
 *   _creatorRootId: string | null,
 *   _retryOfRootId: string | null,
 * }} SessionNode
 */

/** @param {(args: string[]) => any} orca @param {(w: any) => boolean} isOpenWorker @param {number} stopPages @returns {Promise<any[] | null>} */
async function listAllWorkers(orca, isOpenWorker, stopPages) {
  const out = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  /** @type {string | null} */
  let cursor = null;
  let pagesWithoutOpen = 0;
  for (;;) {
    const args = cursor ? ['orchestration', 'worker-list', '--cursor', cursor] : ['orchestration', 'worker-list'];
    const res = await orca(args);
    if (!res || !Array.isArray(res.workers)) {
      if (!cursor) return null;
      break;
    }
    let pageHasOpen = false;
    for (const w of res.workers) {
      if (!w?.dispatchId || seenIds.has(w.dispatchId)) continue;
      seenIds.add(w.dispatchId);
      out.push(w);
      if (isOpenWorker(w)) pageHasOpen = true;
    }
    pagesWithoutOpen = pageHasOpen ? 0 : pagesWithoutOpen + 1;
    if (pagesWithoutOpen >= stopPages) break;
    const next = typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return out;
}

/**
 * @param {Array<{ w: any, show: ShowInfo }>} records
 * @param {Map<string, { role: string, cli: string, model: string, t: string }>} metaByDispatch
 * @param {number} nowMs
 * @returns {{ sessions: Map<string, SessionNode>, rootByMember: Map<string, string> }}
 */
function foldFollowUpChains(records, metaByDispatch, nowMs) {
  const byId = new Map(records.map(r => [r.w.dispatchId, r]));
  /** @param {string} id */
  const chainRootOf = id => {
    let cur = id;
    const seen = new Set([cur]);
    for (;;) {
      const parent = byId.get(cur)?.show.followUpOf;
      if (!parent || !byId.has(parent) || seen.has(parent)) return cur;
      seen.add(parent);
      cur = parent;
    }
  };

  /** @type {Map<string, string>} */
  const rootByMember = new Map();
  /** @type {Map<string, Array<{ w: any, show: ShowInfo }>>} */
  const chains = new Map();
  for (const rec of records) {
    const rootId = chainRootOf(rec.w.dispatchId);
    rootByMember.set(rec.w.dispatchId, rootId);
    let list = chains.get(rootId);
    if (!list) chains.set(rootId, list = []);
    list.push(rec);
  }

  /** @type {Map<string, SessionNode>} */
  const sessions = new Map();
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
    const meta = metaByDispatch.get(rootId) ?? members.map(m => metaByDispatch.get(m.w.dispatchId)).find(Boolean);
    const firstStartMs = parseTimestampMs(root.show.dispatchedAt) ?? parseTimestampMs(meta?.t);
    const latestCompletedMs = parseTimestampMs(latest.show.completedAt);
    const startedAt = firstStartMs !== null ? new Date(firstStartMs).toISOString() : '';
    const completedAt = latestCompletedMs !== null ? new Date(latestCompletedMs).toISOString() : null;
    const runMs = firstStartMs === null
      ? null
      : latestCompletedMs !== null
        ? Math.max(0, latestCompletedMs - firstStartMs)
        : (!TERMINAL_STATES.has(latest.w.state) ? Math.max(0, nowMs - firstStartMs) : null);
    const model = meta?.model || root.show.model;
    const creatorRaw = root.show.creatorDispatchId ?? null;
    const retryRaw = root.show.retryOfDispatchId ?? null;
    sessions.set(rootId, {
      dispatchId: rootId,
      cli: known(meta?.cli) || root.show.cli || '?',
      role: known(meta?.role) || root.show.role,
      state: latest.w.state,
      liveness: latest.w.liveness,
      worktree: root.w.worktree,
      model,
      modelShort: shortenModel(model),
      startedAt,
      completedAt,
      lastProgressAt: TERMINAL_STATES.has(latest.w.state) ? null : (latest.show.lastProgressAt ?? null),
      runMs,
      retryOfDispatchId: retryRaw,
      followUpOf: null,
      followUps: members.length - 1,
      _startMs: firstStartMs,
      _depth: root.show.depth,
      _itemId: root.w.itemId,
      _creatorRootId: creatorRaw ? (rootByMember.get(creatorRaw) || creatorRaw) : null,
      _retryOfRootId: retryRaw ? (rootByMember.get(retryRaw) || retryRaw) : null,
    });
  }
  return { sessions, rootByMember };
}

/** @param {SessionNode} n */
function stripInternal(n) {
  const copy = /** @type {Record<string, any>} */ ({ ...n });
  delete copy._startMs;
  delete copy._depth;
  delete copy._itemId;
  delete copy._creatorRootId;
  delete copy._retryOfRootId;
  delete copy._children;
  return copy;
}

/** @param {SessionNode} lead @param {SessionNode[]} childNodes */
function orderLeadRows(lead, childNodes) {
  const all = [lead, ...childNodes];
  const byId = new Map(all.map(n => [n.dispatchId, n]));

  /** @param {string} id */
  const retryRootOf = id => {
    let cur = byId.get(id);
    const seen = new Set([id]);
    while (cur && cur._retryOfRootId && byId.has(cur._retryOfRootId) && !seen.has(cur._retryOfRootId)) {
      seen.add(cur._retryOfRootId);
      cur = byId.get(cur._retryOfRootId);
    }
    return cur && cur.dispatchId !== id ? cur.dispatchId : null;
  };

  /** @param {SessionNode} a @param {SessionNode} b */
  const byStart = (a, b) => {
    const am = a._startMs ?? Number.MAX_SAFE_INTEGER;
    const bm = b._startMs ?? Number.MAX_SAFE_INTEGER;
    return am - bm || a.dispatchId.localeCompare(b.dispatchId);
  };

  /** @type {Map<string, SessionNode[]>} */
  const retriesByRoot = new Map();
  /** @type {Map<string, SessionNode[]>} */
  const childrenByParent = new Map();
  for (const node of all) {
    if (node.dispatchId === lead.dispatchId) continue;
    const retryRoot = node._retryOfRootId ? retryRootOf(node.dispatchId) : null;
    if (retryRoot) {
      let list = retriesByRoot.get(retryRoot);
      if (!list) retriesByRoot.set(retryRoot, list = []);
      list.push(node);
      continue;
    }
    const parentId = node._creatorRootId && byId.has(node._creatorRootId) ? node._creatorRootId : lead.dispatchId;
    let list = childrenByParent.get(parentId);
    if (!list) childrenByParent.set(parentId, list = []);
    list.push(node);
  }

  /** @type {any[]} */
  const rows = [];
  /** @param {SessionNode} node @param {string} prefix @param {string} num @param {boolean} isRetry @param {boolean} isBoxRoot */
  const visit = (node, prefix, num, isRetry, isBoxRoot) => {
    rows.push({ ...stripInternal(node), num, isRetry });
    const retries = (retriesByRoot.get(node.dispatchId) || []).sort(byStart);
    for (let j = 0; j < retries.length; j++) {
      const retryPrefix = `${prefix}${String.fromCharCode(98 + j)}`;
      visit(retries[j], retryPrefix, retryPrefix, true, false);
    }
    const kids = (childrenByParent.get(node.dispatchId) || []).sort(byStart);
    for (let k = 0; k < kids.length; k++) {
      if (isBoxRoot) {
        const childPrefix = String(k + 2);
        visit(kids[k], childPrefix, `${childPrefix}.`, false, false);
      } else {
        const childPrefix = `${prefix}.${k + 1}`;
        visit(kids[k], childPrefix, childPrefix, false, false);
      }
    }
  };

  visit(lead, '1', '1.', false, true);
  return rows;
}

/** Last time an Orca worker made progress, from its `worker-show` projection: a turn held by its own background task counts from `backgroundWait.since`; a working turn from `modelWait.since` or `now`; an idle one from `evidence.lastObservedAt`.
 * @param {any} projection @param {number} now @returns {number | null} */
export function lastProgressAt(projection, now) {
  const stage = projection?.stage;
  if (typeof stage?.backgroundWait?.since === 'number') return stage.backgroundWait.since;
  if (stage?.activity === 'working') return typeof stage.modelWait?.since === 'number' ? stage.modelWait.since : now;
  const observed = projection?.evidence?.lastObservedAt;
  return typeof observed === 'number' ? observed : null;
}

/** @param {string} proj @param {{ bank?: string, orca?: (args: string[]) => any, items?: any[], now?: number }} [opts] */
export async function workerStates(proj, { bank = BANK, orca = orcaJsonAsync, items, now = Date.now() } = {}) {
  const itemList = items ?? readBacklogItems(proj, { states: false });
  const byCheckout = new Map();
  const byOwner = new Map();
  /** @type {Map<string, string>} */
  const statusById = new Map();
  for (const it of itemList) {
    if (it.checkout) byCheckout.set(it.checkout, it.id);
    if (it.owner) byOwner.set(it.owner, it.id);
    statusById.set(it.id, it.status);
  }

  /** @param {string} worktree */
  const resolveItemId = worktree => {
    if (!worktree) return '';
    const branch = worktreeBranch(worktree);
    if (branch) return byOwner.get(branch) || claimedBy(proj, branch, bank) || '';
    return byCheckout.get(worktree) || '';
  };

  /** @param {any} w */
  const belongsToOpenItem = w => {
    const status = statusById.get(resolveItemId(stripWorkspacePrefix(w.workspace)));
    return status === 'running' || status === 'review';
  };

  const rawWorkers = await listAllWorkers(orca, belongsToOpenItem, cfg('backlog.worker_list_stop_pages_count'));
  if (!rawWorkers) return null;

  const owners = [...byOwner.keys()];
  const workers = [];
  for (const w of rawWorkers) {
    const worktree = stripWorkspacePrefix(w.workspace);
    const branch = worktree ? worktreeBranch(worktree) : '';
    const itemId = resolveItemId(worktree);
    const isSibling = Boolean(branch && owners.some(o => branch.startsWith(`${o}-`)));
    workers.push({ ...w, worktree, itemId, _candidate: Boolean(itemId || !TERMINAL_STATES.has(w.state) || isSibling) });
  }
  if (!workers.some(w => w.itemId)) return new Map();

  /** @type {Record<string, ShowInfo> | null} */
  let diskCache = null;
  let diskDirty = false;
  /** Role named by the worker's task spec in Orca, so a worker started outside `worker-start` (wrapper script) still has one.
   * @param {unknown} runId @param {unknown} taskId @returns {Promise<string>} */
  const taskRole = async (runId, taskId) => {
    if (typeof runId !== 'string' || typeof taskId !== 'string' || !runId || !taskId) return '?';
    const cached = roleByTask.get(taskId);
    if (cached !== undefined) return cached;
    const list = await orca(['orchestration', 'task-list', '--run', runId, '--full']);
    for (const t of Array.isArray(list?.tasks) ? list.tasks : []) {
      if (typeof t?.id !== 'string' || typeof t.spec !== 'string') continue;
      const role = roleFromSpec(t.spec);
      roleByTask.set(t.id, role);
    }
    return roleByTask.get(taskId) ?? '?';
  };

  /** @param {any} w */
  const fetchShow = async w => {
    const terminal = TERMINAL_STATES.has(w.state);
    const memKey = `${bank}\0${w.dispatchId}`;
    if (terminal) {
      if (showMemCache.has(memKey)) return showMemCache.get(memKey);
      if (!diskCache) diskCache = readShowDiskCache(bank);
      const cached = diskCache[w.dispatchId];
      if (cached && Object.hasOwn(cached, 'dispatchedAt') && Object.hasOwn(cached, 'followUpOf') && Object.hasOwn(cached, 'role')) {
        showMemCache.set(memKey, cached);
        return cached;
      }
    }
    const res = await orca(['orchestration', 'worker-show', '--dispatch', w.dispatchId, '--full']);
    const d = res?.dispatch;
    if (!d) return null;
    const effective = res?.worker?.startOptions?.launch?.effective;
    /** @type {ShowInfo} */
    const info = {
      depth: d.depth,
      creatorDispatchId: d.creatorDispatchId ?? null,
      retryOfDispatchId: d.retryOfDispatchId ?? null,
      followUpOf: d.followUpOf ?? null,
      dispatchedAt: d.dispatchedAt ?? null,
      completedAt: d.completedAt ?? null,
      cli: String(effective?.agent || ''),
      model: String(effective?.model || ''),
      role: await taskRole(d.runId, d.taskId),
    };
    if (!terminal) info.lastProgressAt = lastProgressAt(res?.projection, now);
    if (terminal && info.cli && roleByTask.has(d.taskId)) {
      showMemCache.set(memKey, info);
      if (!diskCache) diskCache = readShowDiskCache(bank);
      diskCache[w.dispatchId] = info;
      diskDirty = true;
    }
    return info;
  };

  /** @type {Map<string, { role: string, cli: string, model: string, t: string, terminal: string }>} */
  const metaByDispatch = new Map();
  const subagentDispatches = [];
  const subagentDones = [];
  for (const row of readActions({ project: proj, bank })) {
    if (row.action === 'dispatch' && row.meta?.dispatch_id) {
      metaByDispatch.set(row.meta.dispatch_id, {
        role: row.role || '?',
        cli: String(row.meta.target_cli || row.cli || '?'),
        model: String(row.meta.model || ''),
        t: String(row.t || ''),
        terminal: String(row.meta.terminal || ''),
      });
    } else if (row.meta?.via === 'subagent') {
      if (row.action === 'dispatch') subagentDispatches.push(row);
      else if (row.action === 'unit:done') subagentDones.push(row);
    }
  }

  /** @type {Array<{ w: any, show: ShowInfo }>} */
  const records = [];
  for (const w of workers) {
    if (!w._candidate) continue;
    const show = await fetchShow(w);
    if (show) records.push({ w, show });
  }
  if (diskDirty && diskCache) writeShowDiskCache(bank, diskCache);

  const { sessions, rootByMember } = foldFollowUpChains(records, metaByDispatch, now);
  const out = new Map();
  /** @type {Map<string, SessionNode & { _children: SessionNode[] }>} */
  const leadsById = new Map();

  for (const session of sessions.values()) {
    if (session._depth === 1 && session._itemId) {
      const lead = { ...session, _children: /** @type {SessionNode[]} */ ([]) };
      leadsById.set(session.dispatchId, lead);
      let entry = out.get(session._itemId);
      if (!entry) out.set(session._itemId, entry = { leads: [] });
      entry.leads.push(lead);
    }
  }

  /** @param {SessionNode} session */
  const boxLeadOf = session => {
    let cur = session._creatorRootId;
    const seen = new Set([session.dispatchId]);
    while (cur && !seen.has(cur)) {
      if (leadsById.has(cur)) return leadsById.get(cur);
      seen.add(cur);
      cur = sessions.get(cur)?._creatorRootId ?? null;
    }
    return null;
  };

  for (const session of sessions.values()) {
    if (session._depth <= 1) continue;
    const lead = boxLeadOf(session);
    if (lead) lead._children.push(session);
  }

  /** @type {Map<string, any>} */
  const leadByTerminal = new Map();
  for (const { w } of records) {
    const rootId = rootByMember.get(w.dispatchId) || w.dispatchId;
    const lead = leadsById.get(rootId);
    if (!lead) continue;
    const meta = metaByDispatch.get(w.dispatchId);
    const term = (typeof w.terminal === 'string' && w.terminal) || meta?.terminal || '';
    if (term && !leadByTerminal.has(term)) leadByTerminal.set(term, lead);
  }

  /** @type {Array<{ disp: any, idx: number, done: any }>} */
  const subagentRuns = [];
  /** @type {Map<string, number>} */
  const runIdxByChild = new Map();
  for (let idx = 0; idx < subagentDispatches.length; idx++) {
    const disp = subagentDispatches[idx];
    const cs = disp.meta?.child_session;
    if (cs) {
      const existingIdx = runIdxByChild.get(cs);
      if (existingIdx !== undefined) {
        const prev = subagentRuns[existingIdx].disp;
        const meta = { ...disp.meta };
        if (!meta.model && prev.meta?.model) meta.model = prev.meta.model;
        const role = isRefinableRole(disp.role) && !isRefinableRole(prev.role) ? prev.role : disp.role;
        subagentRuns[existingIdx].disp = { ...disp, role, t: prev.t || disp.t, meta };
        continue;
      }
      runIdxByChild.set(cs, subagentRuns.length);
    }
    subagentRuns.push({ disp, idx, done: null });
  }
  for (const done of subagentDones) {
    const cs = done.meta?.child_session;
    let match;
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

  for (const { disp, idx, done } of subagentRuns) {
    const actor = disp.actor && disp.actor !== '?' ? String(disp.actor) : '';
    const lead = actor ? (leadByTerminal.get(actor) || null) : null;
    if (!lead) continue;
    const startMs = parseTimestampMs(disp.t);
    const completedMs = done ? parseTimestampMs(done.t) : null;
    const leadLive = !TERMINAL_STATES.has(lead.state) && lead.liveness === 'live';
    let state;
    let liveness;
    if (done) {
      const doneStatus = String(done.meta?.status || 'stopped');
      state = doneStatus === 'failed' ? 'failed' : 'succeeded';
      liveness = 'dead';
    } else if (leadLive) {
      state = 'running';
      liveness = 'live';
    } else {
      state = 'stopped';
      liveness = 'dead';
    }
    const model = String(disp.meta?.model || '');
    const role = String(done?.role && done.role !== '?' ? done.role : (disp.role || '?'));
    const runMs = startMs === null
      ? null
      : completedMs !== null
        ? Math.max(0, completedMs - startMs)
        : (liveness === 'live' ? Math.max(0, now - startMs) : null);
    lead._children.push({
      dispatchId: `sub:${disp.meta?.child_session || idx}:${disp.t || ''}`,
      cli: String(disp.cli || '?'),
      role,
      state,
      liveness,
      worktree: lead.worktree,
      model,
      modelShort: shortenModel(model),
      startedAt: startMs !== null ? new Date(startMs).toISOString() : '',
      completedAt: completedMs !== null ? new Date(completedMs).toISOString() : null,
      lastProgressAt: null,
      runMs,
      retryOfDispatchId: null,
      followUpOf: null,
      isSubagent: true,
      _startMs: startMs,
    });
  }

  for (const entry of out.values()) {
    entry.leads = entry.leads.map((/** @type {any} */ lead) => {
      const rows = orderLeadRows(lead, lead._children);
      const leadBase = stripInternal(lead);
      const orderedChildren = rows.filter(r => r.dispatchId !== lead.dispatchId);
      const n = rows.filter(r => r.state !== 'failed' && r.state !== 'stopped').length;
      const m = rows.length;
      const anyLive = rows.some(r => r.liveness === 'live');
      const liveChild = orderedChildren.filter(c => c.liveness === 'live').at(-1);
      const liveMs = leadBase.liveness === 'live' ? leadBase.runMs : (liveChild?.runMs ?? null);
      const red = leadBase.state === 'stopped'
        || leadBase.state === 'failed'
        || orderedChildren.some(c => c.state === 'failed' || c.state === 'stopped')
        || (!anyLive && leadBase.state !== 'succeeded');
      return { ...leadBase, n, m, liveMs, red, rows, children: orderedChildren };
    });
  }

  return out;
}

/** @param {{ leads?: Array<{ state?: string, liveness?: string, children?: Array<{ state?: string, liveness?: string }> }> } | null | undefined} summary @param {string} status @returns {string[]} */
export function workerFlags(summary, status) {
  if (status !== 'running' || !summary) return [];
  const leads = summary.leads || [];
  const flags = [];
  const anyLeadLive = leads.some(l => l.liveness === 'live');
  if (!anyLeadLive && leads.some(l => l.state === 'stopped' || l.state === 'failed')) flags.push('lead stopped');
  let deadChildren = 0;
  let anyLive = false;
  for (const l of leads) {
    if (l.liveness === 'live') anyLive = true;
    for (const c of l.children || []) {
      if (c.liveness === 'live') anyLive = true;
      if (c.state === 'failed' || c.state === 'stopped') deadChildren++;
    }
  }
  if (deadChildren > 0) flags.push(`${deadChildren} worker dead`);
  if (!anyLive) flags.push('no live worker');
  return flags;
}
