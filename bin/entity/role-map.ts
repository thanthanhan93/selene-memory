// Role map entity: the one owner of bank roles, terminal handles and session role entries.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { cfg } from '../infra/config.ts';
import { writeAtomic } from '../infra/fs.ts';
import { orcaJson } from '../infra/orca.ts';
import { isRecord, tryJson, writeJson } from '../infra/util.ts';
import { cacheRoot, initCacheDir } from './cache.ts';
import { BOTS, BOT_CONFIG_FILE, ORCA_BOT_MANIFEST_FILE, orcaBotsDir } from './bot.ts';

const ROLE_MODES: Record<string, 'main' | 'worker'> = {
  lead: 'main',
  bot: 'main',
  dispatcher: 'main',
  brainstormer: 'main',
  reviewer: 'worker',
  implementer: 'worker',
  researcher: 'worker',
  thinker: 'worker',
  'comment-sicko': 'worker',
  'poteto-agent': 'worker',
};
export const ROLES = Object.keys(ROLE_MODES);
export const roleMode = (role: any) => (typeof role === 'string' && Object.hasOwn(ROLE_MODES, role) ? ROLE_MODES[role] : null);
export const isWorkerRole = (role: any) => roleMode(role) === 'worker';

const LEAD_KICKOFF_RE = /^[ \t]*(?:\/lead(?:\s|$)|read\s+\S*prompts\/commands\/lead\/SKILL\.md\b)/im;
const ACT_AS_RE = /prompts\/(?:agents\/([a-z0-9-]+)\.md|commands\/lead\/SKILL\.md)(?:(?!prompts\/(?:agents\/[a-z0-9-]+\.md|commands\/lead\/SKILL\.md))[^\n])*?\bact as that role\b/gim;
const ROLE_MARKER_RE = /prompts\/commands\/lead\/SKILL\.md|^[ \t]*\/lead[ \t]+[a-z0-9][a-z0-9_-]*|prompts\/agents\/([a-z0-9-]+)\.md/gim;

/** First token after a line-anchored `/lead` kickoff prompt, `''` for a kickoff naming the lead skill file, or `null` when the prompt is not a lead kickoff. */
export function parseLeadKickoff(text: unknown): string | null {
  const s = String(text ?? '');
  if (!LEAD_KICKOFF_RE.test(s)) return null;
  return s.match(/^[ \t]*\/lead[ \t]+([^\s]+)/im)?.[1] || '';
}

/** Role a worker task spec names: the role file it says to act as, else its first lead marker (lead skill path, `/lead <id>`) or valid `prompts/agents/<role>.md`; `?` when none. */
export function roleFromSpec(specText: unknown) {
  const s = String(specText ?? '');
  for (const m of s.matchAll(ACT_AS_RE)) {
    if (m[1] === undefined) return 'lead';
    const role = m[1].toLowerCase();
    if (roleMode(role)) return role;
  }
  for (const m of s.matchAll(ROLE_MARKER_RE)) {
    if (m[1] === undefined) return 'lead';
    const role = m[1].toLowerCase();
    if (roleMode(role)) return role;
  }
  return '?';
}

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const isValidHandle = (h: unknown): h is string => typeof h === 'string' && HANDLE_RE.test(h);
export const orcaTerminalHandle = (env: Record<string, string | undefined> = process.env) => String(env.ORCA_TERMINAL_HANDLE || '').trim();
const isOrcaLaunch = (env: Record<string, string | undefined> = process.env) => Boolean(String(env.ORCA_AGENT_LAUNCH || '').trim());

const MAX_WORKER_PAGES = 100;
export function isOrcaDispatched({ handle = '', sessionId = '' }: { handle?: string; sessionId?: string } = {}) {
  const h = typeof handle === 'string' ? handle.trim() : '';
  const s = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!h && !s) return false;
  const structuredId = s ? `structured:${s}` : '';
  const matches = (w: { dispatchStatus?: unknown; agentTerminalHandle?: unknown; resource?: { terminalHandle?: unknown; endpointIncarnation?: unknown } } | null) =>
    (w?.dispatchStatus === 'dispatched' || w?.dispatchStatus === 'pending')
    && ((h && (w.agentTerminalHandle === h || w.resource?.terminalHandle === h))
      || (structuredId && w.resource?.endpointIncarnation === structuredId));
  const seen = new Set<string>();
  let cursor = '';
  for (let page = 0; page < MAX_WORKER_PAGES; page++) {
    const args = ['orchestration', 'worker-list', '--limit', '100', '--full'];
    if (cursor) args.push('--cursor', cursor);
    const result = orcaJson(args);
    if (!Array.isArray(result?.workers)) return false;
    if (result.workers.some(matches)) return true;
    const next = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : '';
    if (!next || seen.has(next)) return false;
    seen.add(next);
    cursor = next;
  }
  return false;
}

const roleMapDir = (bank: string = bankDir()) => join(cacheRoot(bank), 'role-map');
const roleEntryPath = (handle: string, bank: string = bankDir()) => (isValidHandle(handle) ? join(roleMapDir(bank), `${handle}.json`) : '');
const roleMissLogPath = (bank: string = bankDir()) => join(cacheRoot(bank), 'role-map-misses.jsonl');
const spawningMarkerPath = (bank: string = bankDir()) => join(cacheRoot(bank), 'role-map-spawning');
const workerSessionsPath = (bank: string = bankDir()) => join(cacheRoot(bank), 'role-map-worker-sessions');

export function writeSpawningMarker({ bank = bankDir(), now = Date.now() }: { bank?: string; now?: number } = {}) {
  initCacheDir(bank);
  writeAtomic(spawningMarkerPath(bank), `${new Date(now).toISOString()}\n`);
}

function spawningMarkerFresh({ bank = bankDir(), now = Date.now(), windowMs = cfg('timeouts.role_map_spawning_ms') }: { bank?: string; now?: number; windowMs?: number } = {}) {
  let raw = '';
  try { raw = readFileSync(spawningMarkerPath(bank), 'utf8').trim(); } catch {}
  if (!raw) return false;
  const t = Date.parse(raw);
  return Number.isFinite(t) && now - t < Math.max(0, Number(windowMs) || 0);
}

export function writeRoleEntry(handle: string, role: string, { bank = bankDir(), now = Date.now(), item = '' }: { bank?: string; now?: number; item?: string } = {}) {
  if (!isValidHandle(handle)) throw new Error(`invalid terminal handle: ${String(handle || '')}`);
  const mode = roleMode(role);
  if (!mode) throw new Error(`unknown role: ${String(role || '')}; use ${ROLES.join(' | ')}`);
  initCacheDir(bank);
  const cleanItem = (typeof item === 'string' ? item.trim() : '') || readRoleEntry(handle, bank)?.item || '';
  const entry = { handle, role, mode, ...(cleanItem ? { item: cleanItem } : {}), registeredAt: new Date(now).toISOString() };
  writeJson(roleEntryPath(handle, bank), entry);
  return entry;
}

export function readRoleEntry(handle: string, bank: string = bankDir()) {
  const file = roleEntryPath(handle, bank);
  if (!file) return null;
  const v = tryJson(file);
  if (!isRecord(v)) return null;
  const role = typeof v.role === 'string' ? v.role : '';
  const mode = roleMode(role);
  if (!mode) return null;
  const item = typeof v.item === 'string' && v.item.trim() ? v.item.trim() : '';
  return {
    handle: typeof v.handle === 'string' && v.handle ? v.handle : handle,
    role,
    mode,
    ...(item ? { item } : {}),
    registeredAt: typeof v.registeredAt === 'string' ? v.registeredAt : '',
  };
}

const launchEntryPath = (handle: string, bank: string = bankDir()) => (isValidHandle(handle) ? join(roleMapDir(bank), `${handle}.launch.json`) : '');

export function writeLaunchEntry(handle: string, { cli = '', model = '', worktree = '', bank = bankDir(), now = Date.now() }: { cli?: string; model?: string; worktree?: string; bank?: string; now?: number } = {}) {
  if (!isValidHandle(handle)) throw new Error(`invalid terminal handle: ${String(handle || '')}`);
  initCacheDir(bank);
  const entry = {
    handle,
    cli: String(cli ?? ''),
    model: typeof model === 'string' ? model : '',
    worktree: typeof worktree === 'string' ? worktree : '',
    registeredAt: new Date(now).toISOString(),
  };
  writeJson(launchEntryPath(handle, bank), entry);
  return entry;
}

export function readLaunchEntry(handle: string, bank: string = bankDir()) {
  const file = launchEntryPath(handle, bank);
  if (!file) return null;
  const v = tryJson(file);
  if (!isRecord(v)) return null;
  return {
    handle: typeof v.handle === 'string' && v.handle ? v.handle : handle,
    cli: typeof v.cli === 'string' ? v.cli : '',
    model: typeof v.model === 'string' ? v.model : '',
    worktree: typeof v.worktree === 'string' ? v.worktree : '',
    registeredAt: typeof v.registeredAt === 'string' ? v.registeredAt : '',
  };
}

function recordRoleMiss({ handle, waitedMs = 0, source = '', bank = bankDir(), now = Date.now() }: { handle?: string; waitedMs?: number; source?: string; bank?: string; now?: number } = {}) {
  console.error(`bank: role-map: miss for ${handle || '(empty)'} after ${waitedMs}ms${source ? ` (${source})` : ''}; failing open to main`);
  if (!existsSync(bank)) return;
  try {
    initCacheDir(bank);
    appendFileSync(roleMissLogPath(bank), JSON.stringify({ at: new Date(now).toISOString(), handle, waitedMs, ...(source ? { source } : {}) }) + '\n');
  } catch {}
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function resolveHandleRole(handle: string, {
  bank = bankDir(),
  waitMs = cfg('timeouts.role_map_wait_ms'),
  pollMs = cfg('timeouts.role_map_poll_ms'),
  spawningMs = cfg('timeouts.role_map_spawning_ms'),
  poll = isOrcaLaunch(),
  logMiss = true,
  source = '',
}: { bank?: string; waitMs?: number; pollMs?: number; spawningMs?: number; poll?: boolean; logMiss?: boolean; source?: string } = {}) {
  if (!handle) return { hit: false, role: null, mode: 'main', waitedMs: 0 };
  if (!isValidHandle(handle)) {
    if (poll && logMiss) recordRoleMiss({ handle, waitedMs: 0, source: source ? `${source}:invalid` : 'invalid', bank });
    return { hit: false, role: null, mode: 'main', waitedMs: 0 };
  }
  const first = readRoleEntry(handle, bank);
  if (first) return { hit: true, ...first, waitedMs: 0 };
  if (!poll) return { hit: false, role: null, mode: 'main', waitedMs: 0 };
  if (!spawningMarkerFresh({ bank, now: Date.now(), windowMs: spawningMs })) {
    return { hit: false, role: null, mode: 'main', waitedMs: 0 };
  }
  const start = Date.now();
  const deadline = start + Math.max(0, Number(waitMs) || 0);
  const stepMs = Math.max(1, Number(pollMs) || 1);
  while (Date.now() < deadline) {
    const step = Math.min(stepMs, Math.max(1, deadline - Date.now()));
    await sleep(step);
    const found = readRoleEntry(handle, bank);
    if (found) return { hit: true, ...found, waitedMs: Date.now() - start };
  }
  const final = readRoleEntry(handle, bank);
  if (final) return { hit: true, ...final, waitedMs: Date.now() - start };
  const waitedMs = Date.now() - start;
  if (logMiss) recordRoleMiss({ handle, waitedMs, source, bank });
  return { hit: false, role: null, mode: 'main', waitedMs };
}

const BOT_NAMES = new Set(BOTS.map(b => b.name));

export function botRoleFromCwd(cwd: string, home: string = homedir()): string | null {
  if (!cwd || typeof cwd !== 'string' || !home || typeof home !== 'string') return null;
  const botsRoot = resolve(orcaBotsDir(home));
  const rel = relative(botsRoot, resolve(cwd));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const dirName = rel.split(sep)[0];
  const lower = dirName.toLowerCase();
  if (BOT_NAMES.has(lower)) return lower;
  const botDir = join(botsRoot, dirName);
  const isBot = existsSync(join(botDir, BOT_CONFIG_FILE)) || existsSync(join(botDir, ORCA_BOT_MANIFEST_FILE));
  return isBot ? 'bot' : null;
}

export async function resolveSessionRole({
  handle = orcaTerminalHandle(),
  cwd = process.cwd(),
  home = homedir(),
  bank = bankDir(),
  waitMs = cfg('timeouts.role_map_wait_ms'),
  pollMs = cfg('timeouts.role_map_poll_ms'),
  poll = isOrcaLaunch(),
  logMiss = true,
  source = '',
}: { handle?: string; cwd?: string; home?: string; bank?: string; waitMs?: number; pollMs?: number; poll?: boolean; logMiss?: boolean; source?: string } = {}) {
  if (handle) return resolveHandleRole(handle, { bank, waitMs, pollMs, poll, logMiss, source });
  const role = botRoleFromCwd(cwd, home);
  const mode = role ? (roleMode(role) ?? 'main') : 'main';
  return role ? { hit: true, role, mode, waitedMs: 0 } : { hit: false, role: null, mode: 'main', waitedMs: 0 };
}

const SID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;

export const sessionHandleDir = (bank: string = bankDir()) => join(cacheRoot(bank), 'opencode-session-handles');
export const sessionHandlePath = (sid: string, bank: string = bankDir()) => (typeof sid === 'string' && SID_RE.test(sid) ? join(sessionHandleDir(bank), `${sid}.json`) : '');

export function readSessionHandle(sid: string, bank: string = bankDir()) {
  const file = sessionHandlePath(sid, bank);
  if (!file) return '';
  const v = tryJson(file);
  if (!isRecord(v)) return '';
  return isValidHandle(v.handle) ? v.handle : '';
}

const isSessionWorkerRole = (role: unknown) => role === 'worker' || isWorkerRole(role);

export function readSessionRoles(bank: string = bankDir()) {
  const roles = new Map<string, string>();
  let raw = '';
  try { raw = readFileSync(workerSessionsPath(bank), 'utf8'); } catch { return roles; }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [sid, role] = line.split('\t');
    if (!SID_RE.test(sid)) continue;
    const prev = roles.get(sid);
    if (role && roleMode(role)) {
      if (!isSessionWorkerRole(prev) || isWorkerRole(role)) roles.set(sid, role);
    } else if (!prev) {
      roles.set(sid, 'worker');
    }
  }
  return roles;
}

export function markWorkerSession(sid: any, bank: string = bankDir(), role: string = '') {
  if (typeof sid !== 'string' || !SID_RE.test(sid) || !existsSync(bank)) return;
  try {
    initCacheDir(bank);
    const validRole = role && roleMode(role) ? role : '';
    const prev = readSessionRoles(bank).get(sid);
    if (prev && (!validRole || prev === validRole || (isSessionWorkerRole(prev) && !isWorkerRole(validRole)))) return;
    appendFileSync(workerSessionsPath(bank), `${validRole ? `${sid}\t${validRole}` : sid}\n`);
  } catch (e) { const err = e as Error; console.error(`bank: role-map: markWorkerSession: ${err.message}`); }
}
