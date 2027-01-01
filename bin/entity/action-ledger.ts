// Action ledger entity: the one owner of per-project ledger files, entry append and read, role detection and since parsing.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { cfg, DAY_MS } from '../infra/config.ts';
import { branch, project } from '../infra/git.ts';
import { withLock } from '../infra/lock.ts';
import { DATE_RE, today } from '../infra/time.ts';
import { claimedBy, ITEM_KEY_RE, resolveItemFile } from './backlog.ts';
import { cacheRoot, initCacheDir } from './cache.ts';
import { isProjectName } from './project.ts';
import {
  botRoleFromCwd,
  orcaTerminalHandle,
  readRoleEntry,
  readSessionHandle,
  readSessionRoles,
  roleMode,
} from './role-map.ts';

// eslint-disable-next-line no-control-regex -- strips ASCII control chars from ledger lines
const cleanLine = (s: unknown) => String(s ?? '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
const cleanToken = (s: unknown) => cleanLine(s);

function clipUtf8(s: string, maxBytes: number) {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffix = '…';
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = Buffer.from(s, 'utf8').subarray(0, limit).toString('utf8');
  while (Buffer.byteLength(out, 'utf8') > limit || out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out + suffix;
}

export function detectCli(env: Record<string, string | undefined> = process.env) {
  if (env?.ANTIGRAVITY_AGENT || env?.ANTIGRAVITY_CONVERSATION_ID || env?.AGY) return 'agy';
  if (env?.OPENCODE || env?.OPENCODE_CLIENT || env?.OPENCODE_PID) return 'opencode';
  if (env?.CLAUDECODE) return 'claude';
  return '?';
}

function detectSession(cli: string, env: Record<string, string | undefined> = process.env) {
  if (cli === 'agy') return cleanToken(env?.ANTIGRAVITY_CONVERSATION_ID);
  if (cli === 'opencode') return cleanToken(env?.OPENCODE_SESSION_ID);
  if (cli === 'claude') return cleanToken(env?.CLAUDE_CODE_SESSION_ID);
  return '';
}

export const actionLedgerDir = (proj: string, bank: string = bankDir()) => join(bank, 'work', proj, 'ledger');
export const actionLedgerFile = (proj: string, now: Date | string | number = new Date(), bank: string = bankDir()) => {
  const when = now instanceof Date ? now : new Date(now);
  return join(actionLedgerDir(proj, bank), `${today(when).slice(0, 7)}.jsonl`);
};

/** Role a ledger row stores for an agent that runs no bank role (a general-purpose or built-in CLI agent type). */
export const GENERIC_ROLE = 'subagent';

const ledgerRole = (raw: unknown) => {
  const role = cleanToken(raw).toLowerCase();
  return roleMode(role) || role === GENERIC_ROLE ? role : '?';
};

export const FINDING_KINDS = Object.freeze(['spec', 'bug', 'silent-failure', 'test', 'inventory', 'standards', 'docs']);

export interface LedgerEntry {
  t: string;
  cli: string;
  session: string;
  actor: string;
  role: string;
  branch: string;
  item: string;
  action: string;
  detail: string;
  meta?: Record<string, unknown>;
}

export function appendAction(event: { project?: string; action?: string; branch?: string; actor?: string; role?: string; cli?: string; session?: string; item?: string; detail?: string; meta?: Record<string, unknown> } = {}, { bank = bankDir(), cwd = process.cwd(), env = process.env, now = new Date() }: { bank?: string; cwd?: string; env?: Record<string, string | undefined>; now?: Date | string | number } = {}): LedgerEntry | null {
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
      || botRoleFromCwd(cwd));
    const claimed = () => (br !== '?' && br !== 'HEAD' ? claimedBy(proj, br, bank) : '');
    const item = event.item !== undefined ? cleanToken(event.item) : (claimed() || roleEntry?.item || '');
    const detail = clipUtf8(cleanLine(event.detail), cfg('ledger.detail_max_bytes', env));
    const meta = event.meta && typeof event.meta === 'object' && !Array.isArray(event.meta) && Object.keys(event.meta).length > 0 ? event.meta : null;

    const row: LedgerEntry = { t: when.toISOString(), cli, session, actor, role, branch: br, item, action, detail, ...(meta ? { meta } : {}) };
    const file = actionLedgerFile(proj, when, bank);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return row;
  } catch (e) {
    const err = e as Error;
    console.error(`bank: action-ledger: ${err.message}`);
    return null;
  }
}

/** Runs a read-check-append of one project's ledger at most once, under the ledger lock when it is free within `ledger.lock_wait_ms`, else without it: a duplicate row is acceptable, a lost row is not. Failures are reported. */
export function withLedgerLock(proj: string, fn: () => void, { bank = bankDir() }: { bank?: string } = {}) {
  if (!proj || !isProjectName(proj) || !bank || !existsSync(bank)) return;
  let started = false;
  const runOnce = () => {
    if (started) return;
    started = true;
    fn();
  };
  const report = (e: unknown) => console.error(`bank: action-ledger: ${(e as Error).message}`);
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

export function parseSinceMs(since: string | number | Date | null | undefined, now: Date | number = new Date()) {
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

export function updateAction(
  proj: string,
  predicate: (row: LedgerEntry) => boolean,
  updater: (row: LedgerEntry) => LedgerEntry | null,
  { bank = bankDir() }: { bank?: string } = {},
): boolean {
  if (!proj || !isProjectName(proj) || !bank) return false;
  const dir = actionLedgerDir(proj, bank);
  if (!existsSync(dir)) return false;
  const files = readdirSync(dir).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  let updated = false;
  for (const f of files) {
    const file = join(dir, f);
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    let fileChanged = false;
    const outLines: string[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row: unknown;
      try { row = JSON.parse(line); } catch { outLines.push(line); continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { outLines.push(line); continue; }
      if (predicate(row as LedgerEntry)) {
        const next = updater(row as LedgerEntry);
        if (next) {
          const clipped: LedgerEntry = {
            ...next,
            detail: clipUtf8(cleanLine(next.detail), cfg('ledger.detail_max_bytes')),
          };
          outLines.push(JSON.stringify(clipped));
          fileChanged = true;
          continue;
        }
      }
      outLines.push(line);
    }
    if (fileChanged) {
      const tmpFile = join(dir, `.${f}.${process.pid}.${Date.now()}.tmp`);
      try {
        writeFileSync(tmpFile, outLines.join('\n') + '\n', 'utf8');
        renameSync(tmpFile, file);
        updated = true;
      } catch (e) {
        try { rmSync(tmpFile, { force: true }); } catch {}
        console.error(`bank: action-ledger: ${(e as Error).message}`);
      }
    }
  }
  return updated;
}

export function readActions({ project: proj, item = '', since = '', actor = '', session = '', action = '', role = '', bank = bankDir(), now = new Date() }: { project?: string; item?: string; since?: string | number | Date; actor?: string; session?: string; action?: string; role?: string; bank?: string; now?: Date } = {}): LedgerEntry[] {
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
  const rows: LedgerEntry[] = [];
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
