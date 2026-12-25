import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { cfg, DAY_MS } from '../infra/config.mjs';
import { branch, project } from '../infra/git.mjs';
import { withLock } from '../infra/lock.mjs';
import { DATE_RE, today } from '../infra/time.mjs';
import { claimedBy, ITEM_KEY_RE, resolveItemFile } from './backlog.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';
import { isProjectName } from './project.mjs';
import {
  botRoleFromCwd,
  orcaTerminalHandle,
  readDispatcherSession,
  readRoleEntry,
  readSessionHandle,
  readSessionRoles,
  roleMode,
} from './role-map.mjs';

/** @param {unknown} s */
// eslint-disable-next-line no-control-regex -- strips ASCII control chars from ledger lines
const cleanLine = s => String(s ?? '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
/** @param {unknown} s */
const cleanToken = s => cleanLine(s);

/** @param {string} s @param {number} maxBytes */
function clipUtf8(s, maxBytes) {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffix = '…';
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = Buffer.from(s, 'utf8').subarray(0, limit).toString('utf8');
  while (Buffer.byteLength(out, 'utf8') > limit || out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out + suffix;
}

export function detectCli(env = process.env) {
  if (env?.ANTIGRAVITY_AGENT || env?.ANTIGRAVITY_CONVERSATION_ID || env?.AGY) return 'agy';
  if (env?.OPENCODE || env?.OPENCODE_CLIENT || env?.OPENCODE_PID) return 'opencode';
  if (env?.CLAUDECODE) return 'claude';
  return '?';
}

/** @param {string} cli @param {Record<string, string | undefined>} [env] */
export function detectSession(cli, env = process.env) {
  if (cli === 'agy') return cleanToken(env?.ANTIGRAVITY_CONVERSATION_ID);
  if (cli === 'opencode') return cleanToken(env?.OPENCODE_SESSION_ID);
  if (cli === 'claude') return cleanToken(env?.CLAUDE_CODE_SESSION_ID);
  return '';
}

/** @param {string} proj @param {string} [bank] */
export const actionLedgerDir = (proj, bank = BANK) => join(bank, 'work', proj, 'ledger');
/** @param {string} proj @param {Date | string | number} [now] @param {string} [bank] */
export const actionLedgerFile = (proj, now = new Date(), bank = BANK) => {
  const when = now instanceof Date ? now : new Date(now);
  return join(actionLedgerDir(proj, bank), `${today(when).slice(0, 7)}.jsonl`);
};

/** Role a ledger row stores for an agent that runs no bank role (a general-purpose or built-in CLI agent type). */
export const GENERIC_ROLE = 'subagent';

/** Validated ledger role: a bank role (`ROLES`) or `GENERIC_ROLE`, lower-cased, `?` for any other string.
 * @param {unknown} raw */
export const ledgerRole = raw => {
  const role = cleanToken(raw).toLowerCase();
  return roleMode(role) || role === GENERIC_ROLE ? role : '?';
};

const PR_MERGE_RE = /^PR\s+(\d+)\b/i;

export const FINDING_KINDS = Object.freeze(['spec', 'bug', 'silent-failure', 'test', 'inventory', 'standards', 'docs']);

/** @param {unknown} detail */
export function parsePrMerge(detail) {
  const m = String(detail ?? '').trim().match(PR_MERGE_RE);
  return m ? Number(m[1]) : null;
}

/** @param {Record<string, unknown>} e */
export const isPrMerge = e => e?.action === 'merge' && parsePrMerge(e.detail) !== null;

/**
 * @param {{ project?: string, action?: string, branch?: string, actor?: string, role?: string, cli?: string, session?: string, item?: string, detail?: string, meta?: Record<string, unknown> }} [event]
 * @param {{ bank?: string, cwd?: string, env?: Record<string, string | undefined>, now?: Date | string | number }} [opts]
 */
export function appendAction(event = {}, { bank = BANK, cwd = process.cwd(), env = process.env, now = new Date() } = {}) {
  try {
    if (!bank || !existsSync(bank)) return null;
    const proj = cleanToken(event.project) || project(cwd);
    if (!proj || !isProjectName(proj)) return null;
    const when = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(when.getTime())) return null;
    const action = cleanLine(event.action);
    if (!action) return null;

    const br = cleanToken(event.branch) || branch(cwd) || '?';
    const cli = cleanToken(event.cli) || detectCli(env);
    const session = event.session !== undefined ? cleanToken(event.session) : detectSession(cli, env);
    const rawHandle = cleanToken(event.actor) || orcaTerminalHandle(env);
    const handle = rawHandle || (session ? readSessionHandle(session, bank) : '');
    const actor = handle || '?';
    const roleEntry = handle ? readRoleEntry(handle, bank) : null;
    const explicitRole = cleanToken(event.role);
    const sessionRole = !explicitRole && !roleEntry?.role && session ? readSessionRoles(bank).get(session) : '';
    const role = ledgerRole(explicitRole
      || roleEntry?.role
      || (sessionRole && roleMode(sessionRole) ? sessionRole : '')
      || (session && readDispatcherSession(proj, bank)?.sessionId === session ? 'dispatcher' : '')
      || botRoleFromCwd(cwd));
    const claimed = () => (br !== '?' && br !== 'HEAD' ? claimedBy(proj, br, bank) : '');
    const item = event.item !== undefined ? cleanToken(event.item) : (claimed() || roleEntry?.item || '');
    const detail = clipUtf8(cleanLine(event.detail), cfg('ledger.detail_max_bytes', env));
    const meta = event.meta && typeof event.meta === 'object' && !Array.isArray(event.meta) && Object.keys(event.meta).length > 0 ? event.meta : null;

    const row = { t: when.toISOString(), cli, session, actor, role, branch: br, item, action, detail, ...(meta ? { meta } : {}) };
    const file = actionLedgerFile(proj, when, bank);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return row;
  } catch (e) {
    const err = /** @type {Error} */ (e);
    console.error(`bank: action-ledger: ${err.message}`);
    return null;
  }
}

/** Runs a read-check-append of one project's ledger at most once, under the ledger lock when it is free within `ledger.lock_wait_ms`, else without it: a duplicate row is acceptable, a lost row is not. Failures are reported.
 * @param {string} proj @param {() => void} fn @param {{ bank?: string }} [opts] */
export function withLedgerLock(proj, fn, { bank = BANK } = {}) {
  if (!proj || !isProjectName(proj) || !bank || !existsSync(bank)) return;
  let started = false;
  const runOnce = () => {
    if (started) return;
    started = true;
    fn();
  };
  const report = (/** @type {unknown} */ e) => console.error(`bank: action-ledger: ${/** @type {Error} */ (e).message}`);
  try {
    initCacheDir(bank);
    withLock(join(cacheRoot(bank), 'ledger', proj), runOnce, {
      waitMs: cfg('ledger.lock_wait_ms'),
      staleMs: cfg('timeouts.lock_stale_ms'),
      pollMs: cfg('timeouts.lock_poll_ms'),
      label: `ledger ${proj}`,
    });
  } catch (e) {
    report(e);
  }
  try { runOnce(); } catch (e) { report(e); }
}

/** @param {string | number | Date | null | undefined} since @param {Date | number} [now] */
export function parseSinceMs(since, now = new Date()) {
  if (since === undefined || since === null || since === '') return null;
  const raw = String(since).trim();
  const rel = raw.match(/^(\d+)d$/i);
  if (rel) {
    const base = now instanceof Date ? now.getTime() : Number(now);
    return base - Number(rel[1]) * DAY_MS;
  }
  const dayMatch = raw.match(DATE_RE);
  if (dayMatch) return new Date(+dayMatch[1], +dayMatch[2] - 1, +dayMatch[3]).getTime();
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? NaN : parsed;
}

/** @param {{ project?: string, item?: string, since?: string | number | Date, actor?: string, session?: string, action?: string, role?: string, bank?: string, now?: Date }} [opts] */
export function readActions({ project: proj, item = '', since = '', actor = '', session = '', action = '', role = '', bank = BANK, now = new Date() } = {}) {
  if (!proj || !isProjectName(proj) || !bank) return [];
  const dir = actionLedgerDir(proj, bank);
  if (!existsSync(dir)) return [];
  const sinceMs = parseSinceMs(since, now);
  if (Number.isNaN(sinceMs)) return [];
  const itemTrimmed = item ? String(item).trim() : '';
  const isKey = Boolean(itemTrimmed && ITEM_KEY_RE.test(itemTrimmed));
  const resolvedItem = isKey ? resolveItemFile(proj, itemTrimmed, bank)?.id || '' : '';
  const itemUpper = itemTrimmed.toUpperCase();
  const itemPrefix = `${itemTrimmed.toLowerCase()}-`;
  const roleFilter = role ? String(role).trim().toLowerCase() : '';
  const files = readdirSync(dir).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  const rows = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(join(dir, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      if (itemTrimmed) {
        if (isKey) {
          const matchesResolved = Boolean(resolvedItem && row.item === resolvedItem);
          const matchesExact = row.item === itemTrimmed;
          const matchesMetaKey = typeof row.meta?.key === 'string' && row.meta.key.trim().toUpperCase() === itemUpper;
          const matchesPrefix = !resolvedItem && typeof row.item === 'string' && row.item.toLowerCase().startsWith(itemPrefix);
          if (!matchesResolved && !matchesExact && !matchesMetaKey && !matchesPrefix) continue;
        } else if (row.item !== itemTrimmed) {
          continue;
        }
      }
      if (action && row.action !== action) continue;
      if (roleFilter && row.role !== roleFilter) continue;
      if (actor && row.actor !== actor) continue;
      if (session && !(typeof row.session === 'string' && row.session.startsWith(session))) continue;
      if (sinceMs !== null) {
        const ms = Date.parse(row.t);
        if (Number.isNaN(ms) || ms < sinceMs) continue;
      }
      rows.push(row);
    }
  }
  return rows.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}
