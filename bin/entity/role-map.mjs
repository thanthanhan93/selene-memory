import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { cfg } from '../infra/config.mjs';
import { orcaJson } from '../infra/orca.mjs';
import { tryJson, writeJson } from '../infra/util.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';
import { BOTS, BOT_CONFIG_FILE, ORCA_BOT_MANIFEST_FILE, orcaBotsDir } from './bot.mjs';

const ROLE_MODES = /** @type {Record<string, 'main' | 'worker'>} */ ({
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
});
export const ROLES = Object.keys(ROLE_MODES);
/** @param {any} role */
export const roleMode = role => (typeof role === 'string' && Object.hasOwn(ROLE_MODES, role) ? ROLE_MODES[role] : null);
/** @param {any} role */
export const isWorkerRole = role => roleMode(role) === 'worker';

const LEAD_KICKOFF_RE = /^[ \t]*(?:\/lead(?:\s|$)|read\s+\S*prompts\/commands\/lead\/SKILL\.md\b)/im;
const ACT_AS_RE = /prompts\/(?:agents\/([a-z0-9-]+)\.md|commands\/lead\/SKILL\.md)(?:(?!prompts\/(?:agents\/[a-z0-9-]+\.md|commands\/lead\/SKILL\.md))[^\n])*?\bact as that role\b/gim;
const ROLE_MARKER_RE = /prompts\/commands\/lead\/SKILL\.md|^[ \t]*\/lead[ \t]+[a-z0-9][a-z0-9_-]*|prompts\/agents\/([a-z0-9-]+)\.md/gim;

/** First token after a line-anchored `/lead` kickoff prompt, `''` for a kickoff naming the lead skill file, or `null` when the prompt is not a lead kickoff.
 * @param {unknown} text @returns {string | null} */
export function parseLeadKickoff(text) {
  const s = String(text ?? '');
  if (!LEAD_KICKOFF_RE.test(s)) return null;
  return s.match(/^[ \t]*\/lead[ \t]+([^\s]+)/im)?.[1] || '';
}

/** Role a worker task spec names: the role file it says to act as, else its first lead marker (lead skill path, `/lead <id>`) or valid `prompts/agents/<role>.md`; `?` when none.
 * @param {unknown} specText */
export function roleFromSpec(specText) {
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
/** @param {any} h */
export const isValidHandle = h => typeof h === 'string' && HANDLE_RE.test(h);
export const orcaTerminalHandle = (env = process.env) => String(env.ORCA_TERMINAL_HANDLE || '').trim();
const isOrcaLaunch = (env = process.env) => Boolean(String(env.ORCA_AGENT_LAUNCH || '').trim());

/** @param {{ handle?: string, sessionId?: string }} [opts] */
export function isOrcaDispatched({ handle = '', sessionId = '' } = {}) {
  const h = typeof handle === 'string' ? handle.trim() : '';
  const s = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!h && !s) return false;
  const result = orcaJson(['orchestration', 'worker-list', '--limit', '100', '--full']);
  if (!Array.isArray(result?.workers)) return false;
  const structuredId = s ? `structured:${s}` : '';
  return result.workers.some(w =>
    (w?.dispatchStatus === 'dispatched' || w?.dispatchStatus === 'pending')
    && ((h && (w.agentTerminalHandle === h || w.resource?.terminalHandle === h))
      || (structuredId && w.resource?.endpointIncarnation === structuredId)));
}

const roleMapDir = (bank = BANK) => join(cacheRoot(bank), 'role-map');
/** @param {string} handle @param {string} [bank] */
const roleEntryPath = (handle, bank = BANK) => (isValidHandle(handle) ? join(roleMapDir(bank), `${handle}.json`) : '');
const roleMissLogPath = (bank = BANK) => join(cacheRoot(bank), 'role-map-misses.jsonl');
const spawningMarkerPath = (bank = BANK) => join(cacheRoot(bank), 'role-map-spawning');
const workerSessionsPath = (bank = BANK) => join(cacheRoot(bank), 'role-map-worker-sessions');

/** @param {{ bank?: string, now?: number }} [opts] */
export function writeSpawningMarker({ bank = BANK, now = Date.now() } = {}) {
  initCacheDir(bank);
  const target = spawningMarkerPath(bank);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${new Date(now).toISOString()}\n`);
    renameSync(tmp, target);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** @param {{ bank?: string, now?: number, windowMs?: number }} [opts] */
function spawningMarkerFresh({ bank = BANK, now = Date.now(), windowMs = cfg('timeouts.role_map_spawning_ms') } = {}) {
  let raw = '';
  try { raw = readFileSync(spawningMarkerPath(bank), 'utf8').trim(); } catch {}
  if (!raw) return false;
  const t = Date.parse(raw);
  return Number.isFinite(t) && now - t < Math.max(0, Number(windowMs) || 0);
}

/** @param {string} handle @param {string} role @param {{ bank?: string, now?: number, item?: string }} [opts] */
export function writeRoleEntry(handle, role, { bank = BANK, now = Date.now(), item = '' } = {}) {
  if (!isValidHandle(handle)) throw new Error(`invalid terminal handle: ${String(handle || '')}`);
  const mode = roleMode(role);
  if (!mode) throw new Error(`unknown role: ${String(role || '')}; use ${ROLES.join(' | ')}`);
  initCacheDir(bank);
  const cleanItem = (typeof item === 'string' ? item.trim() : '') || readRoleEntry(handle, bank)?.item || '';
  const entry = { handle, role, mode, ...(cleanItem ? { item: cleanItem } : {}), registeredAt: new Date(now).toISOString() };
  writeJson(roleEntryPath(handle, bank), entry);
  return entry;
}

/** @param {string} handle @param {string} [bank] */
export function readRoleEntry(handle, bank = BANK) {
  const file = roleEntryPath(handle, bank);
  if (!file) return null;
  const v = tryJson(file);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const mode = roleMode(v.role);
  if (!mode) return null;
  const item = typeof v.item === 'string' && v.item.trim() ? v.item.trim() : '';
  return {
    handle: typeof v.handle === 'string' && v.handle ? v.handle : handle,
    role: v.role,
    mode,
    ...(item ? { item } : {}),
    registeredAt: typeof v.registeredAt === 'string' ? v.registeredAt : '',
  };
}

/** @param {string} handle @param {string} [bank] */
const launchEntryPath = (handle, bank = BANK) => (isValidHandle(handle) ? join(roleMapDir(bank), `${handle}.launch.json`) : '');

/** @param {string} handle @param {{ cli?: string, model?: string, worktree?: string, bank?: string, now?: number }} [opts] */
export function writeLaunchEntry(handle, { cli = '', model = '', worktree = '', bank = BANK, now = Date.now() } = {}) {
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

/** @param {string} handle @param {string} [bank] */
export function readLaunchEntry(handle, bank = BANK) {
  const file = launchEntryPath(handle, bank);
  if (!file) return null;
  const v = tryJson(file);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return {
    handle: typeof v.handle === 'string' && v.handle ? v.handle : handle,
    cli: typeof v.cli === 'string' ? v.cli : '',
    model: typeof v.model === 'string' ? v.model : '',
    worktree: typeof v.worktree === 'string' ? v.worktree : '',
    registeredAt: typeof v.registeredAt === 'string' ? v.registeredAt : '',
  };
}

/** @param {{ handle?: string, waitedMs?: number, source?: string, bank?: string, now?: number }} [opts] */
function recordRoleMiss({ handle, waitedMs = 0, source = '', bank = BANK, now = Date.now() } = {}) {
  console.error(`bank: role-map: miss for ${handle || '(empty)'} after ${waitedMs}ms${source ? ` (${source})` : ''}; failing open to main`);
  if (!existsSync(bank)) return;
  try {
    initCacheDir(bank);
    appendFileSync(roleMissLogPath(bank), JSON.stringify({ at: new Date(now).toISOString(), handle, waitedMs, ...(source ? { source } : {}) }) + '\n');
  } catch {}
}

/** @param {number} ms */
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** @param {string} handle @param {{ bank?: string, waitMs?: number, pollMs?: number, spawningMs?: number, poll?: boolean, logMiss?: boolean, source?: string }} [opts] */
async function resolveHandleRole(handle, {
  bank = BANK,
  waitMs = cfg('timeouts.role_map_wait_ms'),
  pollMs = cfg('timeouts.role_map_poll_ms'),
  spawningMs = cfg('timeouts.role_map_spawning_ms'),
  poll = isOrcaLaunch(),
  logMiss = true,
  source = '',
} = {}) {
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

/** @param {string} cwd @param {string} [home] */
export function botRoleFromCwd(cwd, home = homedir()) {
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

/** @param {{ handle?: string, cwd?: string, home?: string, bank?: string, waitMs?: number, pollMs?: number, poll?: boolean, logMiss?: boolean, source?: string }} [opts] */
export async function resolveSessionRole({
  handle = orcaTerminalHandle(),
  cwd = process.cwd(),
  home = homedir(),
  bank = BANK,
  waitMs = cfg('timeouts.role_map_wait_ms'),
  pollMs = cfg('timeouts.role_map_poll_ms'),
  poll = isOrcaLaunch(),
  logMiss = true,
  source = '',
} = {}) {
  if (handle) return resolveHandleRole(handle, { bank, waitMs, pollMs, poll, logMiss, source });
  const role = botRoleFromCwd(cwd, home);
  const mode = role ? /** @type {'main' | 'worker'} */ (roleMode(role) ?? 'main') : 'main';
  return role ? { hit: true, role, mode, waitedMs: 0 } : { hit: false, role: null, mode: 'main', waitedMs: 0 };
}

const SID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;

/** @param {string} [bank] */
export const sessionHandleDir = (bank = BANK) => join(cacheRoot(bank), 'opencode-session-handles');
/** @param {string} sid @param {string} [bank] */
export const sessionHandlePath = (sid, bank = BANK) => (typeof sid === 'string' && SID_RE.test(sid) ? join(sessionHandleDir(bank), `${sid}.json`) : '');

/** @param {string} sid @param {string} [bank] */
export function readSessionHandle(sid, bank = BANK) {
  const file = sessionHandlePath(sid, bank);
  if (!file) return '';
  const v = tryJson(file);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '';
  return isValidHandle(v.handle) ? v.handle : '';
}

/** @param {unknown} role */
const isSessionWorkerRole = role => role === 'worker' || isWorkerRole(role);

export function readSessionRoles(bank = BANK) {
  const roles = new Map();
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

/** @param {any} sid @param {string} [bank] @param {string} [role] */
export function markWorkerSession(sid, bank = BANK, role = '') {
  if (typeof sid !== 'string' || !SID_RE.test(sid) || !existsSync(bank)) return;
  try {
    initCacheDir(bank);
    const validRole = role && roleMode(role) ? role : '';
    const prev = readSessionRoles(bank).get(sid);
    if (prev && (!validRole || prev === validRole || (isSessionWorkerRole(prev) && !isWorkerRole(validRole)))) return;
    appendFileSync(workerSessionsPath(bank), `${validRole ? `${sid}\t${validRole}` : sid}\n`);
  } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: role-map: markWorkerSession: ${err.message}`); }
}
