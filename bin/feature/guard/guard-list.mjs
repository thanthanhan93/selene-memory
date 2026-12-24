// Guard list: prints one row per guard with its signal counts and last fire. Used by: bin/cmd/guard.mjs (lazy).
import { existsSync } from 'node:fs';
import { readGuards } from '../../entity/guard.mjs';
import { readSignals } from '../../entity/guard-signal.mjs';
import { tally } from '../../entity/guard-view.mjs';
import { BANK, NO_BANK, ROOT } from '../../infra/roots.mjs';
import { clip } from '../../infra/fs.mjs';
import { one } from '../../infra/util.mjs';
import { usageError } from '../../infra/help.mjs';

const HEADER = ['id', 'scope', 'effect', 'runs', 'fires', 'errors', 'last', 'behaviour'];
const USAGE = 'usage: bank guard list [--scope <scope>] [--json]';
/** @typedef {ReturnType<typeof readGuards>[number]} Guard */
/** @typedef {ReturnType<typeof readSignals>} Signals */

/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {Guard} g @param {Signals} recs */
function rowOf(g, recs) {
  const effect = String(g.fm?.effect ?? '-'), t = tally(recs, g.id);
  return {
    id: g.id, scope: g.scope, effect, runs: t.runs, fires: t.fires, errors: t.errors,
    last: t.last ? t.last.slice(0, 10) : '-',
    behaviour: clip(one(g.fm?.behaviour ?? ''), 60),
  };
}

/** @param {Guard[]} guards @param {Signals} recs */
export function rowsOf(guards, recs) {
  /** @type {Map<string, Signals>} */
  const byGuard = new Map();
  for (const r of recs) {
    if (!r || typeof r.guard !== 'string') continue;
    const list = byGuard.get(r.guard);
    if (list) list.push(r);
    else byGuard.set(r.guard, [r]);
  }
  return [...guards].sort((a, b) => cmp(a.scope, b.scope) || cmp(a.id, b.id)).map(g => rowOf(g, byGuard.get(g.id) ?? []));
}

/** @param {Guard[]} guards @param {Signals} recs */
export function listLines(guards, recs) {
  const table = [HEADER, ...rowsOf(guards, recs).map(r => [
    r.id, r.scope, r.effect, String(r.runs),
    String(r.fires),
    String(r.errors), r.last, r.behaviour,
  ])];
  const w = HEADER.map((_, i) => Math.max(...table.map(r => [...r[i]].length)));
  return table.map(r => r.map((c, i) => (i === r.length - 1 ? c : c + ' '.repeat(w[i] - [...c].length))).join('  ').trimEnd());
}

/** @param {string[]} args @param {{ bank?: string, root?: string }} [ctx] */
export async function main(args, ctx = {}) {
  let scope = '', json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--scope' && i + 1 < args.length && !args[i + 1].startsWith('--')) scope = args[++i];
    else { console.error(usageError('guard', USAGE)); return 2; }
  }
  const bank = ctx.bank ?? BANK;
  const root = ctx.root ?? ROOT;
  if (!existsSync(bank)) { console.error(NO_BANK); return 2; }
  const guards = readGuards(root).filter(g => !scope || g.scope === scope);
  let recs = /** @type {Signals} */ ([]);
  try { recs = readSignals(bank); } catch (e) { const err = /** @type {NodeJS.ErrnoException} */ (e); console.error(`bank: guard list: signals unreadable (${err.code ?? err.message})`); }
  if (!guards.length) { console.log('no guards'); return 0; }
  if (json) {
    console.log(JSON.stringify(rowsOf(guards, recs).map(({ id, scope: s, effect, runs, fires, errors, last, behaviour }) => ({ id, scope: s, effect, runs, fires, errors, last, behaviour }))));
    return 0;
  }
  for (const l of listLines(guards, recs)) console.log(l);
  return 0;
}
