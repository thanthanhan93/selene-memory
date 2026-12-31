// Guard show: prints one guard's declaration, counts per version, message and check source.
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readGuards, checkFile } from '../../entity/guard.ts';
import { readSignals } from '../../entity/guard-signal.ts';
import { findGuard, tally, byVersion, eventsOf } from '../../entity/guard-view.ts';
import { bankDir, noBankMsg, ROOT } from '../../infra/roots.ts';
import { load2 } from '../../infra/fs.ts';
import { one } from '../../infra/util.ts';
import { usageError } from '../../infra/help.ts';

const USAGE = 'usage: bank guard show <id> [--scope <scope>]';
type Guard = ReturnType<typeof readGuards>[number];
type Signals = ReturnType<typeof readSignals>;

const join2 = (v: unknown, sep: string) => (v == null ? [] : ([] as unknown[]).concat(v)).map(x => one(x)).join(sep);
const indent = (text: string) => {
  const t = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  return t.trim() === '' ? ['  (empty)'] : t.split('\n').map(l => '  ' + l);
};
const fixtureCount = (dir: string) => { try { return readdirSync(join(dir, 'fixtures')).filter(f => f.endsWith('.json')).length; } catch { return 0; } };
const counts = (t: { runs: number; fires: number; errors: number }) => `runs=${t.runs} fires=${t.fires} errors=${t.errors}`;

export async function showLines(guard: Guard, recs: Signals) {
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

export async function main(args: string[], ctx: { bank?: string; root?: string } = {}) {
  let id = '', scope = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--scope' && i + 1 < args.length && !args[i + 1].startsWith('--')) scope = args[++i];
    else if (!args[i].startsWith('--') && !id) id = args[i];
    else { console.error(usageError('guard', USAGE)); return 2; }
  }
  if (!id) { console.error(usageError('guard', USAGE)); return 2; }
  const bank = ctx.bank ?? bankDir();
  const root = ctx.root ?? ROOT;
  if (!existsSync(bank)) { console.error(noBankMsg()); return 2; }
  const found = findGuard(readGuards(root), id, scope);
  if (found.error === 'unknown') { console.error(usageError('guard', `bank: guard show: unknown guard ${id}`)); return 2; }
  if (found.error === 'ambiguous') { console.error(usageError('guard', `bank: guard show: ${id} is declared in scopes ${found.scopes.join(', ')}; pass --scope <scope>`)); return 2; }
  let recs: Signals = [];
  try { recs = readSignals(bank); } catch (e) { const err = e as NodeJS.ErrnoException; console.error(`bank: guard show: signals unreadable (${err.code ?? err.message})`); }
  for (const l of await showLines(found.guard, recs)) console.log(l);
  return 0;
}
