// Guard list: prints one row per guard with its signal counts and last fire.
import { existsSync } from 'node:fs';
import { readGuards } from '../../entity/guard.ts';
import { readSignals } from '../../entity/guard-signal.ts';
import { tally } from '../../entity/guard-view.ts';
import { bankDir, noBankMsg, ROOT } from '../../infra/roots.ts';
import { clip } from '../../infra/fs.ts';
import { one } from '../../infra/util.ts';
import { usageError } from '../../infra/help.ts';

const HEADER = ['id', 'scope', 'effect', 'runs', 'fires', 'errors', 'last', 'behaviour'];
const USAGE = 'usage: bank guard list [--scope <scope>] [--json]';
type Guard = ReturnType<typeof readGuards>[number];
type Signals = ReturnType<typeof readSignals>;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function rowOf(g: Guard, recs: Signals) {
  const effect = String(g.fm?.effect ?? '-'), t = tally(recs, g.id);
  return {
    id: g.id, scope: g.scope, effect, runs: t.runs, fires: t.fires, errors: t.errors,
    last: t.last ? t.last.slice(0, 10) : '-',
    behaviour: clip(one(g.fm?.behaviour ?? ''), 60),
  };
}

export function rowsOf(guards: Guard[], recs: Signals) {
  const byGuard = new Map<string, Signals>();
  for (const r of recs) {
    if (!r || typeof r.guard !== 'string') continue;
    const list = byGuard.get(r.guard);
    if (list) list.push(r);
    else byGuard.set(r.guard, [r]);
  }
  return [...guards].sort((a, b) => cmp(a.scope, b.scope) || cmp(a.id, b.id)).map(g => rowOf(g, byGuard.get(g.id) ?? []));
}

export function listLines(guards: Guard[], recs: Signals) {
  const table = [HEADER, ...rowsOf(guards, recs).map(r => [
    r.id, r.scope, r.effect, String(r.runs),
    String(r.fires),
    String(r.errors), r.last, r.behaviour,
  ])];
  const w = HEADER.map((_, i) => Math.max(...table.map(r => [...r[i]].length)));
  return table.map(r => r.map((c, i) => (i === r.length - 1 ? c : c + ' '.repeat(w[i] - [...c].length))).join('  ').trimEnd());
}

export async function main(args: string[], ctx: { bank?: string; root?: string } = {}) {
  let scope = '', json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--scope' && i + 1 < args.length && !args[i + 1].startsWith('--')) scope = args[++i];
    else { console.error(usageError('guard', USAGE)); return 2; }
  }
  const bank = ctx.bank ?? bankDir();
  const root = ctx.root ?? ROOT;
  if (!existsSync(bank)) { console.error(noBankMsg()); return 2; }
  const guards = readGuards(root).filter(g => !scope || g.scope === scope);
  let recs: Signals = [];
  try { recs = readSignals(bank); } catch (e) { const err = e as NodeJS.ErrnoException; console.error(`bank: guard list: signals unreadable (${err.code ?? err.message})`); }
  if (!guards.length) { console.log('no guards'); return 0; }
  if (json) {
    console.log(JSON.stringify(rowsOf(guards, recs).map(({ id, scope: s, effect, runs, fires, errors, last, behaviour }) => ({ id, scope: s, effect, runs, fires, errors, last, behaviour }))));
    return 0;
  }
  for (const l of listLines(guards, recs)) console.log(l);
  return 0;
}
