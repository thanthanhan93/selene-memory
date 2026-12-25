// Guard dispatcher: runs the guards of one hook event, fails open, records every run and fire. Used by: bin/cmd/guard.mjs `run`.
import { BANK, ROOT } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { project } from '../../infra/git.mjs';
import { readGuards, CELLS, CLIS, MOMENT_OF } from '../../entity/guard.mjs';
import { cacheRoot } from '../../entity/cache.mjs';
import { appendSignal } from '../../entity/guard-signal.mjs';
import { matchGuard, matchError } from '../../entity/guard-match.mjs';
import { orcaTerminalHandle, resolveSessionRole, markWorkerSession } from '../../entity/role-map.mjs';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIM = () => import('./guard-limits.mjs'), CHECK = () => import('./guard-check.mjs'), REPLY = () => import('./guard-reply.mjs');

/** @typedef {ReturnType<typeof readGuards>[number]} Guard */
/** @typedef {import('./guard-reply.mjs').GuardReply} GuardReply */
/** @typedef {{ id: string, effect: string, version: string, message: string }} Fire */
/** @typedef {{ decide?: typeof import('./guard-check.mjs').decide, readGuards?: typeof readGuards }} DispatchDeps */
/** @typedef {typeof import('./guard-limits.mjs')} Lim */
/** @typedef {{ m: keyof typeof CELLS, cli: string, event: Record<string, unknown>, bank: string, root: string, now: Date, deps: DispatchDeps, waitedMs: number, sid: string, wrote: boolean, dead: boolean, noProject: boolean, project?: string, errs: Map<string, string>, fires: Fire[], lim: Lim | null }} DispatchCtx */

/** @param {unknown} v */
const list = v => v == null ? [] : /** @type {unknown[]} */ ([]).concat(v).map(String);
const none = () => ({ reply: /** @type {GuardReply | null} */ (null), wrote: false, sent: () => {} });
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {unknown} s */
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
/** @param {string} where @param {unknown} detail */
const dlog = (where, detail) => { try { console.error(`bank guard: ${where}: ${oneLine(detail)}`); } catch {} };

/** @param {DispatchCtx} x */
const proj = x => (x.project ??= project(/** @type {string} */ (x.event.cwd) || ''));
/** @param {DispatchCtx} x @param {Record<string, unknown>} r */
function write(x, r) {
  const agent = x.event.agent_id ? { agent_id: String(x.event.agent_id) } : {};
  if (appendSignal({ cli: x.cli, event: x.m, ...r, ...agent }, /** @type {Parameters<typeof appendSignal>[1]} */ (/** @type {unknown} */ ({ bank: x.bank, project: proj(x), sid: x.sid, now: x.now })))) x.wrote = true;
}
/** @param {DispatchCtx} x @param {{ guard: string, version: string, kind: string, detail?: string, quiet?: boolean, effect?: string }} r */
function rec(x, r) {
  if (x.dead) return;
  if (!x.noProject) { x.noProject = true; if (proj(x) === '') write(x, { guard: '-', version: '', kind: 'dispatcher', detail: 'no-project' }); }
  write(x, r);
  if (r.kind === 'error' && !r.quiet && r.guard !== '-' && !x.errs.has(r.guard)) x.errs.set(r.guard, /** @type {string} */ (r.detail));
}
/** @param {DispatchCtx} x @param {Guard} g @param {string} detail @param {boolean} [quiet] @param {unknown} [err] */
const fail = (x, g, detail, quiet, err) => { const er = /** @type {Error | undefined} */ (err); rec(x, { guard: g.id, version: g.version, kind: 'error', detail, quiet }); dlog(g.id, er ? `${detail}: ${er?.message ?? err}` : detail); };

/** @param {Guard} g @param {{ detail?: string }} d @param {string} effect @returns {Fire} */
function fireOf(g, d, effect) {
  const body = String(g.body ?? '').trim();
  return {
    id: g.id, effect, version: g.version,
    message: d.detail ? `${body}\n${d.detail}` : body,
  };
}

/** @param {DispatchCtx} x @param {Guard} g @param {typeof import('./guard-check.mjs').decide} decide @param {number} timeoutMs */
async function step(x, g, decide, timeoutMs) {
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

/** @param {DispatchCtx} x @param {typeof import('./guard-reply.mjs').composeReply | null} compose @param {string} [failure] */
function answer(x, compose, failure) {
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
  const fresh = x.lim ? notes.filter(([k]) => /** @type {Lim} */ (x.lim).unclaimed(x.sid, k)) : [];
  return {
    reply: fresh.length ? /** @type {GuardReply} */ ({ ...(reply ?? {}), systemMessage: fresh.map(n => n[1]).join('\n') }) : reply,
    wrote: x.wrote,
    sent: () => { for (const [k] of fresh) /** @type {Lim} */ (x.lim).claim(x.sid, k); },
  };
}
const DISPATCHER_KEY = '-dispatcher', HEARTBEAT_KEY = '-heartbeat';

/** @param {DispatchCtx} x @param {Guard[]} targeted @param {number} budgetMs */
async function flow(x, targeted, budgetMs) {
  const decide = x.deps.decide ?? (await CHECK()).decide;
  const timeoutMs = Math.max(1, Math.floor(budgetMs * cfg('budgets.guard_check_budget_fraction')));
  await Promise.all(targeted.map(async g => { const f = await step(x, g, decide, timeoutMs); if (f && !x.dead) x.fires.push(f); }));
}

/** @param {DispatchCtx} x */
async function run(x) {
  /** @type {Guard[]} */
  let guards;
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

/**
 * @param {{ moment?: string, cli?: string, event?: Record<string, unknown>, bank?: string, root?: string, now?: Date }} [opts]
 * @param {DispatchDeps} [deps]
 */
export async function dispatch({ moment, cli, event, bank = BANK, root = ROOT, now = new Date() } = {}, deps = {}) {
  const m = moment ?? MOMENT_OF[/** @type {keyof typeof MOMENT_OF} */ (event?.hook_event_name)];
  if (!Object.hasOwn(CELLS, m) || !CLIS.includes(/** @type {string} */ (cli)) || !isObj(event)) return none();
  let ev = event, waitedMs = 0;
  if (!ev.agent_id) {
    const handle = orcaTerminalHandle();
    const cwd = typeof ev.cwd === 'string' && ev.cwd ? ev.cwd : process.cwd();
    if (ev.hook_event_name === 'SessionStart') {
      if (m !== 'subagent-start') return none();
      const waitBudget = Math.max(0, cfg('timeouts.guard_dispatch_ms') - cfg('timeouts.guard_check_ms'));
      const roleInfo = await resolveSessionRole({ handle, cwd, bank, waitMs: Math.min(cfg('timeouts.role_map_wait_ms'), waitBudget), source: 'guard subagent-start' });
      waitedMs = roleInfo.waitedMs || 0;
      if (roleInfo.hit && roleInfo.role) markWorkerSession(/** @type {string} */ (ev.session_id), bank, roleInfo.role);
      if (!roleInfo.hit || roleInfo.mode !== 'worker') return none();
      ev = { ...ev, agent_id: String(ev.session_id || handle || `bot:${roleInfo.role}`), agent_type: roleInfo.role, top_level_worker: true };
    } else {
      const roleInfo = await resolveSessionRole({ handle, cwd, bank, poll: false, logMiss: false });
      if (roleInfo.hit && roleInfo.role) markWorkerSession(/** @type {string} */ (ev.session_id), bank, roleInfo.role);
      if (roleInfo.hit && roleInfo.mode === 'worker') {
        ev = { ...ev, agent_id: String(ev.session_id || handle || `bot:${roleInfo.role}`), agent_type: roleInfo.role, top_level_worker: true };
      }
    }
  }
  /** @type {DispatchCtx} */
  const x = { m: /** @type {keyof typeof CELLS} */ (m), cli: /** @type {string} */ (cli), event: ev, bank, root, now, deps, waitedMs, sid: String(ev.session_id || 'unknown'), wrote: false, dead: false, noProject: false, errs: new Map(), fires: [], lim: null };
  try { return await run(x); } catch (e) { const err = /** @type {Error} */ (e); x.dead = true; dlog('dispatcher', `crash: ${err?.message ?? e}`); return { reply: /** @type {GuardReply | null} */ (null), wrote: x.wrote, sent: () => {} }; }
}
