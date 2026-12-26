// Ledger command: queries ledger rows and appends one entry.
import { existsSync } from 'node:fs';
import { BANK, NO_BANK } from '../../infra/roots.mjs';
import { project } from '../../infra/git.mjs';
import { prsByHead } from '../../infra/gh.mjs';
import { isProjectName } from '../../entity/project.mjs';
import { resolveItemFile } from '../../entity/backlog.mjs';
import { appendAction, parseSinceMs, readActions } from '../../entity/action-ledger.mjs';
import { usageError } from '../../infra/help.mjs';

const USAGE = 'usage: bank ledger [--item <id|key>] [--action <action>] [--role <role>] [--since <date|Nd>] [--actor <handle>] [--session <id>] [--project <name>] | ledger add --action <action> [--item <id>] [--detail <text>] [--branch <b>] [--cli <c>] [--session <id>] [--project <name>] [--actor <handle>] [--role <role>]';
const VALUE_FLAGS = new Set(['--action', '--item', '--detail', '--branch', '--cli', '--session', '--project', '--actor', '--role', '--since']);

/** @param {string[]} args @returns {{ ok: true, flags: Record<string, string> } | { ok: false, error: string }} */
function parseFlags(args) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (!VALUE_FLAGS.has(k)) return { ok: false, error: `unknown option ${k}` };
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) return { ok: false, error: `${k} needs a value` };
    out[k.slice(2)] = v;
    i++;
  }
  return { ok: true, flags: out };
}

/** @param {string[]} args @param {{ bank?: string, cwd?: string, env?: NodeJS.ProcessEnv }} [opts] */
function addSubcommand(args, { bank = BANK, cwd = process.cwd(), env = process.env } = {}) {
  const parsed = parseFlags(args);
  if (!parsed.ok) { console.error(usageError('ledger', `bank: ledger add: ${/** @type {{ ok: false, error: string }} */ (parsed).error}`)); return 2; }
  const { action, item, detail, branch: br, cli, session, project: proj, actor, role } = parsed.flags;
  if (!action) { console.error(usageError('ledger', 'bank: ledger add: missing --action')); return 2; }
  if (!existsSync(bank)) return 0;
  const resolvedProj = proj || project(cwd);
  if (!resolvedProj || !isProjectName(resolvedProj)) {
    console.error(usageError('ledger', `bank: ledger add: ${resolvedProj ? `invalid project name '${resolvedProj}'` : 'needs a project (git repo or --project <name>)'}`));
    return 2;
  }
  let resolvedItem = item;
  if (item !== undefined) {
    try { resolvedItem = resolveItemFile(resolvedProj, item, bank)?.id || item; } catch {}
  }
  try {
    appendAction(
      { action, detail: detail || '', ...(resolvedItem !== undefined ? { item: resolvedItem } : {}), ...(br ? { branch: br } : {}), ...(cli ? { cli } : {}), ...(session !== undefined ? { session } : {}), ...(proj ? { project: proj } : {}), ...(actor ? { actor } : {}), ...(role ? { role } : {}) },
      { bank, cwd, env },
    );
  } catch (e) {
    console.error(`bank: ledger add: ${/** @type {Error} */ (e).message}`);
  }
  return 0;
}

/**
 * @param {{ action?: string, branch?: string }} row
 * @param {Map<string, string>} cache
 * @param {string} cwd
 * @param {(cwd: string, branch: string) => { ok?: boolean, prs?: Array<{ number?: number }> }} lookupPrs
 */
function joinPrLabel(row, cache, cwd, lookupPrs) {
  if (row.action !== 'commit') return '';
  const br = row.branch;
  if (!br || br === '?' || br === 'HEAD' || !cwd) return '';
  if (!cache.has(br)) {
    let label = '';
    try {
      const res = lookupPrs(cwd, br);
      if (res?.ok && Array.isArray(res.prs) && res.prs.length) {
        const nums = [...new Set(res.prs.map(p => p?.number).filter(n => typeof n === 'number'))].sort((a, b) => a - b);
        if (nums.length) label = `PR ${nums.map(n => `#${n}`).join(', ')}`;
      }
    } catch {}
    cache.set(br, label);
  }
  return /** @type {string} */ (cache.get(br));
}

/** @param {Array<{ t?: string, cli?: string, session?: string, actor?: string, role?: string, item?: string, action?: string, detail?: string, branch?: string }>} rows @param {{ cwd?: string, lookupPrs?: typeof prsByHead }} [opts] */
export function formatLedgerLines(rows, { cwd = process.cwd(), lookupPrs = prsByHead } = {}) {
  if (!rows.length) return ['no ledger events'];
  /** @type {Map<string, string>} */
  const prCache = new Map();
  const cells = rows.map(r => {
    const pr = joinPrLabel(r, prCache, cwd, lookupPrs);
    const detail = [r.detail || '', pr ? `(${pr})` : ''].filter(Boolean).join(' ');
    const sid = r.session ? String(r.session).slice(0, 8) : '-';
    return [r.t || '?', r.cli || '?', sid, r.actor || '?', r.role || '?', r.item || '-', r.action || '?', detail];
  });
  const widths = [0, 1, 2, 3, 4, 5, 6].map(col => Math.max(...cells.map(row => row[col].length)));
  return cells.map(row => {
    const head = widths.map((w, col) => row[col].padEnd(w)).join('  ');
    return row[7] ? `${head}  ${row[7]}` : head;
  });
}

/** @param {string[]} args @param {{ bank?: string, cwd?: string, lookupPrs?: typeof prsByHead }} [opts] */
function readSubcommand(args, { bank = BANK, cwd = process.cwd(), lookupPrs = prsByHead } = {}) {
  if (!existsSync(bank)) { console.error(NO_BANK); return 2; }
  const parsed = parseFlags(args);
  if (!parsed.ok) { console.error(usageError('ledger', `bank: ledger: ${/** @type {{ ok: false, error: string }} */ (parsed).error}\n${USAGE}`)); return 2; }
  const { item = '', action = '', role = '', since = '', actor = '', session = '', project: rawProj = '' } = parsed.flags;
  const proj = rawProj || project(cwd);
  if (!proj || !isProjectName(proj)) {
    console.error(usageError('ledger', 'bank: ledger needs a project (git repo or --project <name>)'));
    return 2;
  }
  if (since && Number.isNaN(parseSinceMs(since))) {
    console.error(usageError('ledger', `bank: ledger: invalid --since '${since}' (use YYYY-MM-DD, Nd, or ISO timestamp)`));
    return 2;
  }
  const rows = readActions(/** @type {Parameters<typeof readActions>[0]} */ (/** @type {unknown} */ ({ project: proj, item, action, role, since, actor, session, bank })));
  for (const line of formatLedgerLines(rows, { cwd, lookupPrs })) console.log(line);
  return 0;
}

/** @param {string[]} [args] @param {{ bank?: string, cwd?: string, env?: NodeJS.ProcessEnv, lookupPrs?: typeof prsByHead }} [opts] */
export async function ledgerMain(args = [], opts = {}) {
  const clean = args.filter(x => x !== undefined && x !== null);
  if (clean[0] === 'add') return addSubcommand(clean.slice(1), opts);
  return readSubcommand(clean, opts);
}
