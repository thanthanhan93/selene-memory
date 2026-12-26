// Guard show: prints one guard's declaration, counts per version, message and check source.
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readGuards, checkFile } from '../../entity/guard.mjs';
import { readSignals } from '../../entity/guard-signal.mjs';
import { findGuard, tally, byVersion, eventsOf } from '../../entity/guard-view.mjs';
import { BANK, NO_BANK, ROOT } from '../../infra/roots.mjs';
import { load2 } from '../../infra/fs.mjs';
import { one } from '../../infra/util.mjs';
import { usageError } from '../../infra/help.mjs';

const USAGE = 'usage: bank guard show <id> [--scope <scope>]';
/** @typedef {ReturnType<typeof readGuards>[number]} Guard */
/** @typedef {ReturnType<typeof readSignals>} Signals */

/** @param {unknown} v @param {string} sep */
const join2 = (v, sep) => (v == null ? [] : /** @type {unknown[]} */ ([]).concat(v)).map(x => one(x)).join(sep);
/** @param {string} text */
const indent = text => {
  const t = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  return t.trim() === '' ? ['  (empty)'] : t.split('\n').map(l => '  ' + l);
};
/** @param {string} dir */
const fixtureCount = dir => { try { return readdirSync(join(dir, 'fixtures')).filter(f => f.endsWith('.json')).length; } catch { return 0; } };
/** @param {{ runs: number, fires: number, errors: number }} t */
const counts = t => `runs=${t.runs} fires=${t.fires} errors=${t.errors}`;

/** @param {Guard} guard @param {Signals} recs */
export async function showLines(guard, recs) {
  const fm = guard.fm ?? {}, effect = String(fm.effect ?? '');
  const out = [
    `id: ${guard.id}`,
    `scope: ${guard.scope}`,
    `behaviour: ${one(fm.behaviour ?? '')}`,
    `witness: ${join2(fm.source, ' | ')}`,
    `event: ${eventsOf(fm).join(', ')}`,
    `fact: ${one(fm.fact ?? '')}`,
    `effect: ${effect}`,
    `created: ${one(fm.created ?? '')}`,
    `version: ${guard.version}`,
  ];
  out.push(`tests: ${fixtureCount(guard.dir)} fixture(s)`);
  out.push(`counts (all versions): ${counts(tally(recs, guard.id))}`);
  for (const v of byVersion(recs, guard.id)) out.push(`counts v${v.version}${v.version === guard.version ? ' (current)' : ''}: ${counts(v)}`);
  out.push('message:', ...indent(guard.body ?? ''));
  const checkPath = guard.hasCheck ? checkFile(guard.dir) : null;
  if (checkPath) out.push(`${basename(checkPath)} (trusted code):`, ...indent(load2(checkPath)));
  return out;
}

/** @param {string[]} args @param {{ bank?: string, root?: string }} [ctx] */
export async function main(args, ctx = {}) {
  let id = '', scope = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--scope' && i + 1 < args.length && !args[i + 1].startsWith('--')) scope = args[++i];
    else if (!args[i].startsWith('--') && !id) id = args[i];
    else { console.error(usageError('guard', USAGE)); return 2; }
  }
  if (!id) { console.error(usageError('guard', USAGE)); return 2; }
  const bank = ctx.bank ?? BANK;
  const root = ctx.root ?? ROOT;
  if (!existsSync(bank)) { console.error(NO_BANK); return 2; }
  const found = findGuard(readGuards(root), id, scope);
  if (found.error === 'unknown') { console.error(usageError('guard', `bank: guard show: unknown guard ${id}`)); return 2; }
  if (found.error === 'ambiguous') { console.error(usageError('guard', `bank: guard show: ${id} is declared in scopes ${found.scopes.join(', ')}; pass --scope <scope>`)); return 2; }
  let recs = /** @type {ReturnType<typeof readSignals>} */ ([]);
  try { recs = readSignals(bank); } catch (e) { const err = /** @type {NodeJS.ErrnoException} */ (e); console.error(`bank: guard show: signals unreadable (${err.code ?? err.message})`); }
  for (const l of await showLines(found.guard, recs)) console.log(l);
  return 0;
}
