// Guard dispatcher: runs the guards of one hook event, fails open, records every run and fire.
import { BANK, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { project } from '../../infra/git.ts';
import { readGuards, CELLS, CLIS, MOMENT_OF } from '../../entity/guard.ts';
import { cacheRoot } from '../../entity/cache.ts';
import { appendSignal } from '../../entity/guard-signal.ts';
import { matchGuard, matchError } from '../../entity/guard-match.ts';
import { orcaTerminalHandle, resolveSessionRole, markWorkerSession } from '../../entity/role-map.ts';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuardReply } from './guard-reply.ts';

const LIM = () => import('./guard-limits.ts'), CHECK = () => import('./guard-check.ts'), REPLY = () => import('./guard-reply.ts');

type Guard = ReturnType<typeof readGuards>[number];
type Fire = { id: string; effect: string; version: string; message: string };
type DispatchDeps = { decide?: typeof import('./guard-check.ts').decide; readGuards?: typeof readGuards };
type Lim = typeof import('./guard-limits.ts');
type DispatchCtx = { m: keyof typeof CELLS; cli: string; event: Record<string, unknown>; bank: string; root: string; now: Date; deps: DispatchDeps; waitedMs: number; sid: string; wrote: boolean; dead: boolean; noProject: boolean; project?: string; errs: Map<string, string>; fires: Fire[]; lim: Lim | null };

const list = (v: unknown) => v == null ? [] : ([] as unknown[]).concat(v).map(String);
const none = () => ({ reply: null as GuardReply | null, wrote: false, sent: () => {} });
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
const dlog = (where: string, detail: unknown) => { try { console.error(`bank guard: ${where}: ${oneLine(detail)}`); } catch {} };

const proj = (x: DispatchCtx) => (x.project ??= project((x.event.cwd as string) || ''));
function write(x: DispatchCtx, r: Record<string, unknown>) {
  const agent = x.event.agent_id ? { agent_id: String(x.event.agent_id) } : {};
  if (appendSignal({ cli: x.cli, event: x.m, ...r, ...agent }, { bank: x.bank, project: proj(x), sid: x.sid, now: x.now })) x.wrote = true;
}
function rec(x: DispatchCtx, r: { guard: string; version: string; kind: string; detail?: string; quiet?: boolean; effect?: string }) {
  if (x.dead) return;
  if (!x.noProject) { x.noProject = true; if (proj(x) === '') write(x, { guard: '-', version: '', kind: 'dispatcher', detail: 'no-project' }); }
  write(x, r);
  if (r.kind === 'error' && !r.quiet && r.guard !== '-' && !x.errs.has(r.guard)) x.errs.set(r.guard, r.detail as string);
}
const fail = (x: DispatchCtx, g: Guard, detail: string, quiet?: boolean, err?: unknown) => { const er = err as Error | undefined; rec(x, { guard: g.id, version: g.version, kind: 'error', detail, quiet }); dlog(g.id, er ? `${detail}: ${er?.message ?? err}` : detail); };

function fireOf(g: Guard, d: { detail?: string }, effect: string): Fire {
  const body = String(g.body ?? '').trim();
  return {
    id: g.id, effect, version: g.version,
    message: d.detail ? `${body}\n${d.detail}` : body,
  };
}

async function step(x: DispatchCtx, g: Guard, decide: typeof import('./guard-check.ts').decide, timeoutMs: number) {
  try {
    rec(x, { guard: g.id, version: g.version, kind: 'run' });
    if (!g.fm) return fail(x, g, 'unreadable');
    const declared = list(g.fm.effect);
    if (declared.length !== 1 || !Object.values(CELLS).flat().includes(declared[0])) return fail(x, g, 'unknown-effect');
    const [effect] = declared;
    if (!CELLS[x.m].includes(effect)) return fail(x, g, 'not-a-cell', true);
    const bad = matchError(g.fm);
    if (bad) return fail(x, g, bad);
    if (!matchGuard(g.fm, x.event)) return null;
    let env = {};
    if (g.hasCheck) {
      try {
        const stateDir = join(existsSync(x.bank) ? cacheRoot(x.bank) : join(tmpdir(), 'bank-no-bank-cache'), 'guard-state', g.scope, g.id);
        mkdirSync(stateDir, { recursive: true });
        env = { BANK_GUARD_STATE_DIR: stateDir };
      } catch (e) { const err = /** @type {Error} */ (e); env = {}; dlog(g.id, `state-dir: ${err?.message ?? e}`); }
    }
    const d = await decide(g, x.event, { timeoutMs, env });
    if (d.error) return fail(x, g, `check: ${d.error}`);
    if (!d.fire) return null;
    return fireOf(g, d, effect);
  } catch (e) { return fail(x, g, 'crash', false, e); }
}

function answer(x: DispatchCtx, compose: typeof import('./guard-reply.ts').composeReply | null, failure?: string) {
  if (failure) rec(x, { guard: '-', version: '', kind: 'dispatcher', detail: failure });
  const shown = [...x.fires];
  let reply = compose ? compose(x.m, shown).reply : null;
  if (reply?.hookSpecificOutput && x.event.hook_event_name === 'SessionStart') {
    reply = { ...reply, hookSpecificOutput: { ...reply.hookSpecificOutput, hookEventName: 'SessionStart' } };
  }
  for (const f of shown) rec(x, { guard: f.id, version: f.version, kind: 'fire', effect: f.effect });
  x.dead = true;
  const notes = [...x.errs].map(([id, detail]) => [id, `guard ${id}: ${detail} (failed open; later errors are recorded only)`]);
  if (failure) notes.push([DISPATCHER_KEY, `guards failed open for this event: ${failure} (later dispatcher errors are recorded only)`]);
  const fresh = x.lim ? notes.filter(([k]) => (x.lim as Lim).unclaimed(x.sid, k)) : [];
  return {
    reply: fresh.length ? ({ ...(reply ?? {}), systemMessage: fresh.map(n => n[1]).join('\n') } as GuardReply) : reply,
    wrote: x.wrote,
    sent: () => { for (const [k] of fresh) (x.lim as Lim).claim(x.sid, k); },
  };
}
const DISPATCHER_KEY = '-dispatcher', HEARTBEAT_KEY = '-heartbeat';

async function flow(x: DispatchCtx, targeted: Guard[], budgetMs: number) {
  const decide = x.deps.decide ?? (await CHECK()).decide;
  const timeoutMs = Math.max(1, Math.floor(budgetMs * cfg('budgets.guard_check_budget_fraction')));
  await Promise.all(targeted.map(async g => { const f = await step(x, g, decide, timeoutMs); if (f && !x.dead) x.fires.push(f); }));
}

async function run(x: DispatchCtx) {
  let guards: Guard[];
  try { guards = (x.deps.readGuards ?? readGuards)(x.root); }
  catch (e) {
    const err = /** @type {Error} */ (e);
    dlog('dispatcher', `read-declarations: ${err?.message ?? e}`);
    x.lim = await LIM();
    return answer(x, null, 'read-declarations');
  }
  if (!guards.length) return none();
  const lim = x.lim = await LIM();
  if (lim.unclaimed(x.sid, HEARTBEAT_KEY)) { rec(x, { guard: '-', version: '', kind: 'dispatcher', detail: 'heartbeat' }); if (x.wrote) lim.claim(x.sid, HEARTBEAT_KEY); }
  const targeted = guards.filter(g => (g.scope === 'global' || g.scope === proj(x)) && (!g.fm || list(g.fm.event).includes(x.m)));
  if (!targeted.length) return { ...none(), wrote: x.wrote };
  const { composeReply } = await REPLY();
  const budgetMs = Math.max(1, lim.DISPATCH_TIMEOUT_MS() - (x.waitedMs || 0));
  const p = flow(x, targeted, budgetMs);
  p.catch(() => {});
  try {
    const out = await lim.withDeadline(p, budgetMs);
    if (!out.timedOut) return answer(x, composeReply);
    dlog('dispatcher', 'timeout');
    return answer(x, composeReply, 'timeout');
  } catch (e) {
    const err = /** @type {Error} */ (e);
    dlog('dispatcher', `crash: ${err?.message ?? e}`);
    return answer(x, composeReply, 'crash');
  }
}

export async function dispatch({ moment, cli, event, bank = BANK, root = ROOT, now = new Date() }: { moment?: string; cli?: string; event?: Record<string, unknown>; bank?: string; root?: string; now?: Date } = {}, deps: DispatchDeps = {}) {
  const m = moment ?? MOMENT_OF[event?.hook_event_name as keyof typeof MOMENT_OF];
  if (!Object.hasOwn(CELLS, m) || !CLIS.includes(cli as string) || !isObj(event)) return none();
  let ev = event, waitedMs = 0;
  if (!ev.agent_id) {
    const handle = orcaTerminalHandle();
    const cwd = typeof ev.cwd === 'string' && ev.cwd ? ev.cwd : process.cwd();
    if (ev.hook_event_name === 'SessionStart') {
      if (m !== 'subagent-start') return none();
      const waitBudget = Math.max(0, cfg('timeouts.guard_dispatch_ms') - cfg('timeouts.guard_check_ms'));
      const roleInfo = await resolveSessionRole({ handle, cwd, bank, waitMs: Math.min(cfg('timeouts.role_map_wait_ms'), waitBudget), source: 'guard subagent-start' });
      waitedMs = roleInfo.waitedMs || 0;
      if (roleInfo.hit && roleInfo.role) markWorkerSession(ev.session_id as string, bank, roleInfo.role);
      if (!roleInfo.hit || roleInfo.mode !== 'worker') return none();
      ev = { ...ev, agent_id: String(ev.session_id || handle || `bot:${roleInfo.role}`), agent_type: roleInfo.role, top_level_worker: true };
    } else {
      const roleInfo = await resolveSessionRole({ handle, cwd, bank, poll: false, logMiss: false });
      if (roleInfo.hit && roleInfo.role) markWorkerSession(ev.session_id as string, bank, roleInfo.role);
      if (roleInfo.hit && roleInfo.mode === 'worker') {
        ev = { ...ev, agent_id: String(ev.session_id || handle || `bot:${roleInfo.role}`), agent_type: roleInfo.role, top_level_worker: true };
      }
    }
  }
  const x: DispatchCtx = { m: m as keyof typeof CELLS, cli: cli as string, event: ev, bank, root, now, deps, waitedMs, sid: String(ev.session_id || 'unknown'), wrote: false, dead: false, noProject: false, errs: new Map(), fires: [], lim: null };
  try { return await run(x); } catch (e) { const err = e as Error; x.dead = true; dlog('dispatcher', `crash: ${err?.message ?? e}`); return { reply: null as GuardReply | null, wrote: x.wrote, sent: () => {} }; }
}
