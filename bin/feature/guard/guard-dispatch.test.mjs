import test from 'node:test';
import assert from 'node:assert/strict';
import { mkbank, tmp, mkrepo, GUARD_DEADLINE_MS } from '../../testkit.mjs';
import { mkdirSync, writeFileSync, existsSync, renameSync, readFileSync, copyFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readGuards } from '../../entity/guard.mjs';
import { readSignals } from '../../entity/guard-signal.mjs';
import { tally } from '../../entity/guard-view.mjs';
import { dispatch } from './guard-dispatch.mjs';
import { decide } from './guard-check.mjs';
import { writeRoleEntry, readSessionRoles, roleMode } from '../../entity/role-map.mjs';
/** @param {string} sid @param {string} bank */
const isWorkerSession = (sid, bank) => { const r = readSessionRoles(bank).get(sid); return r === 'worker' || roleMode(r) === 'worker'; };

/** @template T @param {Record<string, string | undefined>} vars @param {() => Promise<T>} fn @returns {Promise<T>} */
const withEnv = async (vars, fn) => {
  /** @type {Record<string, string | undefined>} */
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
/** @param {string} name @param {() => Promise<void>} fn @param {Record<string, string | undefined>} [env] */
const T = (name, fn, env = {}) => test(name, () => withEnv({ TMPDIR: tmp(), ...env }, fn));
/** @param {string} bank @param {string} id @param {Record<string, unknown>} fm @param {string} [body] @param {string} [check] */
const addGuard = (bank, id, fm, body = 'stop it', check) => { const d = join(bank, 'guards', 'global', id); mkdirSync(d, { recursive: true }); const head = Object.entries({ id, behaviour: 'b', fact: 'f', parent: 'user order', source: 'user order', created: '2026-11-02', ...fm }).map(([k, v]) => `${k}: ${v}`).join('\n'); writeFileSync(join(d, 'GUARD.md'), `---\n${head}\n---\n${body}\n`); if (check) writeFileSync(join(d, 'check.mjs'), check); return d; };
const NOW = new Date('2026-11-02T10:00:00Z');
const ev = (o = {}) => ({ session_id: 'sess-aaaa1111', cwd: tmp(), hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf x' }, ...o });
/** @param {string} bank @param {{ event?: Record<string, unknown>, args?: Record<string, unknown> }} [o] @param {Record<string, unknown>} [deps] */
const go = async (bank, o = {}, deps) => { const r = await dispatch({ moment: 'before-tool', cli: 'claude', event: ev(o.event), bank, root: bank, now: NOW, ...o.args }, deps); const { sent = () => {}, ...rest } = r; sent(); return rest; };
/** @param {string} bank */
const kinds = bank => readSignals(bank).map(r => `${r.guard}:${r.kind}${r.detail ? ':' + r.detail : ''}`).filter(k => k !== '-:dispatcher:no-project' && k !== '-:dispatcher:heartbeat');
const counted = () => {
  /** @type {(string | undefined)[]} */
  const ids = [];
  /** @type {typeof decide} */
  const wrap = (g, e, o) => { ids.push(g.id); return decide(g, e, o); };
  return { ids, decide: wrap };
};
const BLOCK = { event: 'before-tool', effect: 'block', 'match-tool': 'Bash', 'match-command': 'rm -rf' };
const PROMPT = { event: 'prompt-submit' };
const STOP = { hook_event_name: 'Stop' };
const TRUE = 'export default () => ({ fire: true });';
const AFTER = { event: { hook_event_name: 'PostToolUse' }, args: { moment: 'after-tool' } };
/** @param {Record<string, unknown> | null | undefined} r */
const denied = r => (/** @type {{ hookSpecificOutput?: { permissionDecision?: string } } | null | undefined} */ (r))?.hookSpecificOutput?.permissionDecision === 'deny';
/** @param {string} bank */
const noWork = bank => assert.equal(existsSync(join(bank, 'work')), false);

T('dispatch: no guard for the event returns null and writes only the heartbeat', async () => {
  const bank = mkbank();
  assert.deepEqual(await go(bank), { reply: null, wrote: false });
  noWork(bank);
  addGuard(bank, 'no-rm', BLOCK);
  assert.equal((await go(bank, { event: { hook_event_name: 'UserPromptSubmit' }, args: { moment: 'prompt-submit' } })).reply, null);
  assert.deepEqual(readSignals(bank).filter(r => r.detail !== 'no-project').map(r => `${r.guard}:${r.kind}:${r.detail}`), ['-:dispatcher:heartbeat']);
});

T('dispatch: unknown moment returns null and writes nothing', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  assert.deepEqual(await go(bank, { args: { moment: 'bogus' } }), { reply: null, wrote: false });
  noWork(bank);
  const r = await go(bank, { args: { moment: undefined } });
  assert.ok(denied(r.reply));
});

T('dispatch: a firing block guard replies deny with its id and records run and fire', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(r.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.equal(r.reply.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.reply.hookSpecificOutput.permissionDecisionReason, /no-rm/);
  assert.equal(r.wrote, true);
  const recs = readSignals(bank).filter(x => x.guard !== '-');
  assert.deepEqual(recs.map(x => x.kind).sort(), ['fire', 'run']);
  const [{ version }] = readGuards(bank);
  for (const x of recs) { assert.equal(x.guard, 'no-rm'); assert.equal(x.version, version); }
  const fire = recs.find(x => x.kind === 'fire');
  assert.ok(fire);
  assert.equal(fire.effect, 'block');
});

T('dispatch: a guard behind a symlinked guard folder or a symlinked scope still denies', async () => {
  const store = mkbank();
  const real = addGuard(store, 'no-rm', BLOCK);
  const linkedFolder = mkbank();
  mkdirSync(join(linkedFolder, 'guards', 'global'), { recursive: true });
  symlinkSync(real, join(linkedFolder, 'guards', 'global', 'no-rm'), 'dir');
  assert.ok(denied((await go(linkedFolder)).reply), 'symlinked guard folder');
  const linkedScope = mkbank();
  mkdirSync(join(linkedScope, 'guards'), { recursive: true });
  symlinkSync(join(store, 'guards', 'global'), join(linkedScope, 'guards', 'global'), 'dir');
  assert.ok(denied((await go(linkedScope)).reply), 'symlinked scope');
});

T('dispatch: a match miss is a run, not a fire', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank, { event: { tool_input: { command: 'ls' } } });
  assert.equal(r.reply, null);
  assert.equal(r.wrote, true);
  assert.deepEqual(kinds(bank), ['no-rm:run']);
});

T('dispatch: unreadable declaration is recorded and the other guards still run', async () => {
  const bank = mkbank();
  mkdirSync(join(bank, 'guards', 'global', 'bad'), { recursive: true });
  writeFileSync(join(bank, 'guards', 'global', 'bad', 'GUARD.md'), 'no frontmatter here\n');
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.ok(kinds(bank).includes('bad:error:unreadable'));
});

T('dispatch: a check.mjs that throws is an error record and does not stop other guards', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { throw new Error(\'boom\') }');
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(kinds(bank).some(k => k.startsWith('bad:error:check')));
  assert.ok(denied(r.reply));
});

T('dispatch: a check.mjs that never settles ends as an error record before the deadline', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => new Promise(() => {});');
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(denied(r.reply));
  const k = kinds(bank);
  assert.ok(k.some(x => x.startsWith('bad:error:check')));
  assert.ok(!k.includes('-:dispatcher:timeout'));
}, { BANK_GUARD_DISPATCH_TIMEOUT_MS: GUARD_DEADLINE_MS });

T('dispatch: an effect outside the vocabulary is an error and does nothing', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'before-tool', effect: 'telepathy', 'match-tool': 'Bash' });
  addGuard(bank, 'no-rm', BLOCK);
  const c = counted();
  const r = await go(bank, {}, { decide: c.decide });
  assert.ok(kinds(bank).includes('g:error:unknown-effect'));
  assert.deepEqual(c.ids, ['no-rm']);
  assert.ok(denied(r.reply));
});

T('dispatch: an effect name that is a path is refused', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'before-tool', effect: '../x', 'match-tool': 'Bash' });
  const c = counted();
  await go(bank, {}, { decide: c.decide });
  assert.ok(kinds(bank).includes('g:error:unknown-effect'));
  assert.deepEqual(c.ids, []);
});

T('dispatch: a guard declaring more than one effect is an unknown-effect error, never decided, and other guards still decide', async () => {
  const bank = mkbank();
  addGuard(bank, 'multi', { event: 'before-tool', effect: '[block, inject]', 'match-tool': 'Bash' }, 'two', TRUE);
  addGuard(bank, 'no-rm', BLOCK);
  const c = counted();
  const r = await go(bank, {}, { decide: c.decide });
  assert.ok(kinds(bank).includes('multi:error:unknown-effect'));
  assert.deepEqual(c.ids, ['no-rm']);
  assert.ok(denied(r.reply));
});

T('dispatch: several inject guards join into one reply with every id', async () => {
  const bank = mkbank();
  addGuard(bank, 'one', { ...PROMPT, effect: 'inject' }, 'un\ndeux', TRUE);
  addGuard(bank, 'two', { ...PROMPT, effect: 'inject' }, 'trois é "q"', TRUE);
  const r = await go(bank, { event: { hook_event_name: 'UserPromptSubmit' }, args: { moment: 'prompt-submit' } });
  const c = r.reply?.hookSpecificOutput?.additionalContext;
  assert.ok(c);
  for (const s of ['one', 'two', 'un\ndeux', 'trois é "q"']) assert.ok(c.includes(s), s);
});

T('dispatch: a relay effect guard is an unknown effect and is not dispatched', async () => {
  const bank = mkbank();
  addGuard(bank, 'r', { event: 'prompt-submit', effect: 'relay' }, 'queued msg', TRUE);
  await go(bank, { event: { hook_event_name: 'UserPromptSubmit' }, args: { moment: 'prompt-submit' } });
  assert.ok(kinds(bank).includes('r:error:unknown-effect'));
  assert.ok(!kinds(bank).some(k => k.startsWith('r:fire')));
});

T('dispatch: an inject guard at after-tool keeps its direct delivery in the after-tool reply', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'after-tool', effect: 'inject', 'match-tool': 'Bash' }, 'right now', TRUE);
  const r = await go(bank, AFTER);
  assert.ok(r.reply?.hookSpecificOutput?.additionalContext, 'direct inject reply at after-tool');
  assert.match(r.reply.hookSpecificOutput.additionalContext, /right now/);
});

T('dispatch: a subagent-start inject guard replies SubagentStart additionalContext', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'subagent-start', effect: 'inject' }, 'child rule', TRUE);
  const r = await go(bank, { event: { hook_event_name: 'SubagentStart' }, args: { moment: 'subagent-start' } });
  assert.ok(r.reply?.hookSpecificOutput?.additionalContext);
  assert.equal(r.reply.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.match(r.reply.hookSpecificOutput.additionalContext, /g: child rule/);
});

T('dispatch: readGuards throwing records dispatcher and fails open', async () => {
  const bank = mkbank();
  /** @type {string[]} */
  const err = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r;
  try { r = await go(bank, {}, { readGuards: () => { throw new Error('boom'); } }); } finally { console.error = le; }
  assert.ok(r.reply);
  assert.equal(r.reply.hookSpecificOutput, undefined);
  assert.deepEqual(kinds(bank), ['-:dispatcher:read-declarations']);
  assert.equal(err.length, 1);
  assert.match(err[0], /^bank guard: /);
  assert.match(err[0], /read-declarations/);
});

T('dispatch: an unwritable signal store does not change the reply', async () => {
  const bank = mkbank();
  writeFileSync(join(bank, '.cache'), 'a file, not a folder');
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.equal(r.wrote, false);
});

T('dispatch: an unknown cli returns null and writes nothing', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  assert.deepEqual(await go(bank, { args: { cli: 'vim' } }), { reply: null, wrote: false });
  noWork(bank);
});

T('dispatch: an unresolved project is recorded as dispatcher no-project and routed to work/global', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  await go(bank);
  const np = () => readSignals(bank).filter(r => r.guard === '-' && r.kind === 'dispatcher' && r.detail === 'no-project');
  assert.equal(np().length, 1);
  assert.deepEqual({ guard: readSignals(bank)[0].guard, detail: readSignals(bank)[0].detail }, { guard: '-', detail: 'no-project' });
  assert.ok(existsSync(join(bank, '.cache', 'guards', 'global')));
  await go(bank);
  assert.equal(np().length, 2);
});

T('dispatch: the first error per guard and session also returns a systemMessage, later ones only record', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { throw new Error(\'boom\') }');
  const r1 = await go(bank);
  assert.ok(r1.reply?.systemMessage);
  assert.match(r1.reply.systemMessage, /bad/);
  assert.doesNotMatch(r1.reply.systemMessage, /\n/);
  assert.equal((await go(bank)).reply, null);
  assert.equal(kinds(bank).filter(k => k.startsWith('bad:error:check')).length, 2);
  const r3 = await go(bank, { event: { session_id: 'sess-bbbb2222' } });
  assert.ok(r3.reply?.systemMessage);
  assert.match(r3.reply.systemMessage, /bad/);
});

T('dispatch: records carry agent_id from the event', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  await go(bank, { event: { agent_id: 'sub1' } });
  const a = readSignals(bank);
  assert.ok(a.length >= 3);
  for (const r of a) assert.equal(r.agent_id, 'sub1');
  const bank2 = mkbank();
  addGuard(bank2, 'no-rm', BLOCK);
  await go(bank2);
  for (const r of readSignals(bank2)) assert.equal('agent_id' in r, false);
});

T('dispatch: records never hold the fact or the check detail', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => ({ fire: true, detail: \'sk-TESTSECRET\' });');
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.doesNotMatch(JSON.stringify(readSignals(bank)), /TESTSECRET/);
});

T('dispatch: every record and message carries the guard id', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  addGuard(bank, 'no-rm-two', { ...BLOCK, 'match-command': 'rm' });
  addGuard(bank, 'quiet', { ...BLOCK, 'match-command': 'zzz' });
  const r = await go(bank);
  for (const x of readSignals(bank)) assert.ok(typeof x.guard === 'string' && x.guard !== '');
  const reason = r.reply?.hookSpecificOutput?.permissionDecisionReason;
  assert.ok(reason);
  for (const id of ['no-rm', 'no-rm-two']) assert.ok(reason.includes(id), id);
});

T('dispatch: hand-edited bad regex in match-command records error and fails open while other guards still decide', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad-re', { ...BLOCK, 'match-command': 'rm ((' });
  const r = await go(bank);
  assert.equal(r.reply?.hookSpecificOutput?.permissionDecision, undefined);
  assert.ok(r.reply?.systemMessage);
  assert.match(r.reply.systemMessage, /bad-re: bad-regex:match-command/);
  assert.ok(kinds(bank).includes('bad-re:error:bad-regex:match-command'));
  const both = mkbank();
  addGuard(both, 'bad-re', { ...BLOCK, 'match-command': 'rm ((' });
  addGuard(both, 'no-rm', BLOCK);
  const c = counted();
  const r2 = await go(both, {}, { decide: c.decide });
  assert.ok(denied(r2.reply));
  assert.deepEqual(c.ids, ['no-rm']);
  assert.ok(kinds(both).includes('bad-re:error:bad-regex:match-command'));
});

T('dispatch: an unknown match key records error and fails open while other guards still decide', async () => {
  const bank = mkbank();
  addGuard(bank, 'odd-key', { ...BLOCK, 'match-foo': 'zzz' });
  addGuard(bank, 'no-rm', BLOCK);
  const c = counted();
  const r = await go(bank, {}, { decide: c.decide });
  assert.ok(denied(r.reply));
  assert.deepEqual(c.ids, ['no-rm']);
  const reason = r.reply?.hookSpecificOutput?.permissionDecisionReason;
  assert.ok(reason);
  assert.match(reason, /^no-rm/m);
  assert.doesNotMatch(reason, /^odd-key:/m);
  assert.ok(kinds(bank).includes('odd-key:error:unknown-match-key:match-foo'));
});

T('dispatch: a single-effect guard fires the declared effect without a choice from check.mjs', async () => {
  const bank = mkbank();
  addGuard(bank, 'single', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' }, 'body', TRUE);
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.equal(readSignals(bank).find(x => x.kind === 'fire')?.effect, 'block');
});

T('dispatch: a guard with check.mjs gets a state dir created and passed; a match-only guard creates none', async () => {
  const bank = mkbank();
  addGuard(bank, 'with-check', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' }, 'msg',
    `import { existsSync } from 'node:fs';
export default (event, ctx) => ({ fire: !!ctx?.state?.dir && existsSync(ctx.state.dir) });`);
  addGuard(bank, 'match-only', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' });
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.ok(existsSync(join(bank, '.cache', 'guard-state', 'global', 'with-check')));
  assert.equal(existsSync(join(bank, '.cache', 'guard-state', 'global', 'match-only')), false);
});

T('dispatch: a check.mjs that throws logs a bank guard stderr line and keeps reply semantics', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { throw new Error(\'boom\') }');
  /** @type {string[]} */
  const err = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r1, r2;
  try { r1 = await go(bank); r2 = await go(bank); } finally { console.error = le; }
  assert.ok(r1.reply?.systemMessage);
  assert.match(r1.reply.systemMessage, /bad/);
  assert.equal(r2.reply, null);
  assert.ok(err.length >= 1);
  for (const line of err) assert.match(line, /^bank guard: /);
  assert.ok(err.some(l => l.includes('bad') && l.includes('check')), err.join('\n'));
});

T('dispatch: a failed check records the error kind in the signal detail and the user notice', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => "nope"');
  const r = await go(bank);
  assert.deepEqual(kinds(bank).filter(k => k.startsWith('bad:error')), ['bad:error:check: bad-return']);
  assert.ok(r.reply?.systemMessage);
  assert.match(r.reply.systemMessage, /guard bad: check: bad-return/);
});

T('dispatch: a stale turn-end call is skipped even when a guard declares turn-end', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'turn-end', effect: 'inject' }, 'later', TRUE);
  assert.deepEqual(await go(bank, { event: STOP, args: { moment: 'turn-end' } }), { reply: null, wrote: false });
  noWork(bank);
});
T('dispatch: a pair outside CELLS is skipped, recorded as not-a-cell, and gives no systemMessage while other guards still decide', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'before-tool', effect: 'inject', 'match-tool': 'Bash' }, 'later', TRUE);
  const r = await go(bank);
  assert.equal(r.reply, null);
  assert.ok(kinds(bank).includes('g:error:not-a-cell'));
  const both = mkbank();
  addGuard(both, 'g', { event: 'before-tool', effect: 'inject', 'match-tool': 'Bash' }, 'later', TRUE);
  addGuard(both, 'no-rm', BLOCK);
  const c = counted();
  const r2 = await go(both, {}, { decide: c.decide });
  assert.ok(denied(r2.reply));
  assert.equal(r2.reply?.systemMessage, undefined);
  assert.deepEqual(c.ids, ['no-rm']);
  assert.ok(kinds(both).includes('g:error:not-a-cell'));
});
T('dispatch: after-tool block is also outside CELLS', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { event: 'after-tool', effect: 'block', 'match-tool': 'Bash' }, 'late', TRUE);
  const r = await go(bank, AFTER);
  assert.equal(r.reply, null);
  assert.ok(kinds(bank).includes('g:error:not-a-cell'));
});
T('dispatch: the cli field is ignored: a guard with cli [opencode] fires on claude', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', { ...BLOCK, cli: '[opencode]' }, 'stop it', TRUE);
  assert.ok(denied((await go(bank)).reply));
});
T('dispatch: a check that still returns effect or rewrite fires the declared effect', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', BLOCK, 'stop it', 'export default () => ({ fire: true, effect: "inject", rewrite: {} });');
  const r = await go(bank);
  assert.ok(denied(r.reply));
  assert.ok(!kinds(bank).includes('g:error:check'));
});
T('dispatch: prompt-submit no longer drains a queue', async () => {
  const bank = mkbank();
  let called = false;
  const drain = () => { called = true; return [{ id: 'old', message: 'stale queued text' }]; };
  const r = await go(bank, { event: { hook_event_name: 'UserPromptSubmit' }, args: { moment: 'prompt-submit' } }, { drain });
  assert.deepEqual(r, { reply: null, wrote: false });
  assert.equal(called, false);
});
T('dispatch: the event reaches the check unchanged, agent_id included', async () => {
  const bank = mkbank();
  addGuard(bank, 'g', BLOCK, 'stop it', "export default e => e.agent_id === 'sub1' && e.agent_type === 'critic';");
  assert.ok(denied((await go(bank, { event: { agent_id: 'sub1', agent_type: 'critic' } })).reply));
});
T('dispatch: an effect outside every cell (fix) is an unknown-effect error and does not fire', async () => {
  const bank = mkbank();
  addGuard(bank, 'old-fix', { event: 'after-tool', effect: 'fix', 'match-tool': 'Bash' }, 'legacy', TRUE);
  const r = await go(bank, AFTER);
  assert.ok(kinds(bank).includes('old-fix:error:unknown-effect'));
  assert.ok(!kinds(bank).some(k => k.startsWith('old-fix:fire')));
  assert.match(r.reply?.systemMessage ?? '', /old-fix/);
});

/** @param {string} bank @param {string} scope @param {string} id @param {Record<string, unknown>} fm */
const scoped = (bank, scope, id, fm) => { const d = addGuard(bank, id, fm); const to = join(bank, 'guards', scope, id); mkdirSync(join(to, '..'), { recursive: true }); renameSync(d, to); };
T('dispatch: a project guard runs only in its own project; global runs everywhere', async () => {
  const bank = mkbank(), repo = mkrepo('mine');
  scoped(bank, 'other', 'theirs', BLOCK);
  scoped(bank, 'mine', 'ours', BLOCK);
  const r = await go(bank, { event: { cwd: repo } });
  assert.ok(r.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.match(r.reply.hookSpecificOutput.permissionDecisionReason, /ours/);
  assert.doesNotMatch(r.reply.hookSpecificOutput.permissionDecisionReason, /theirs/);
  assert.equal((await go(bank)).reply, null);
});

T('dispatch: a passed dispatch deadline tells the user once per session that guards failed open', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  const deps = { decide: () => new Promise(() => {}) };
  const r1 = await go(bank, {}, deps);
  assert.match(r1.reply?.systemMessage ?? '', /guards failed open.*timeout/);
  assert.ok(r1.reply);
  assert.equal(r1.reply.hookSpecificOutput, undefined);
  assert.equal((await go(bank, {}, deps)).reply, null);
}, { BANK_GUARD_DISPATCH_TIMEOUT_MS: '200' });

T('dispatch: a declarations read failure tells the user once per session', async () => {
  const bank = mkbank();
  const deps = { readGuards: () => { throw new Error('boom'); } }, le = console.error;
  console.error = () => {};
  try {
    assert.match((await go(bank, {}, deps)).reply?.systemMessage ?? '', /guards failed open.*read-declarations/);
    assert.equal((await go(bank, {}, deps)).reply, null);
  } finally { console.error = le; }
});

T('dispatch: a reply never sent does not consume the first-error notice', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { throw new Error(\'boom\') }');
  const raw = () => dispatch({ moment: 'before-tool', cli: 'claude', event: ev(), bank, root: bank, now: NOW });
  const r1 = await raw();
  assert.ok(r1.reply);
  assert.ok(r1.reply.systemMessage);
  assert.match(r1.reply.systemMessage, /bad/);
  const r2 = await raw();
  assert.ok(r2.reply?.systemMessage);
  assert.match(r2.reply.systemMessage, /bad/);
  r2.sent?.();
  assert.equal((await raw()).reply, null);
});

T('dispatch: one dispatcher heartbeat per session when any guard exists, whatever the moment', async () => {
  const bank = mkbank();
  addGuard(bank, 'p', { event: 'prompt-submit', effect: 'inject' }, 'x', TRUE);
  const beats = () => readSignals(bank).filter(r => r.guard === '-' && r.kind === 'dispatcher' && r.detail === 'heartbeat').length;
  await go(bank);
  await go(bank);
  assert.equal(beats(), 1);
  await go(bank, { event: { session_id: 'sess-bbbb2222' } });
  assert.equal(beats(), 2);
});

T('dispatch: a block decided before the deadline still holds when another guard runs past it', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  addGuard(bank, 'slow', BLOCK);
  const deps = { decide: /** @param {{ id: string }} g */ g => g.id === 'slow' ? new Promise(() => {}) : Promise.resolve({ fire: true }) };
  const r = await go(bank, {}, deps);
  assert.ok(denied(r.reply));
  assert.ok(r.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.ok(r.reply.systemMessage);
  assert.match(r.reply.hookSpecificOutput.permissionDecisionReason, /no-rm/);
  assert.match(r.reply.systemMessage, /timeout/);
  assert.ok(kinds(bank).includes('no-rm:fire'));
}, { BANK_GUARD_DISPATCH_TIMEOUT_MS: '200' });

T('dispatch: selects global and event-project guards for the moment, skipping other projects and moments', async () => {
  const bank = mkbank(), repo = mkrepo('mine');
  addGuard(bank, 'g-pre', BLOCK);
  scoped(bank, 'mine', 'p-pre', BLOCK);
  scoped(bank, 'other', 'o-pre', BLOCK);
  addGuard(bank, 'g-prompt', { ...PROMPT, effect: 'inject' }, 'p', TRUE);
  const r = await go(bank, { event: { cwd: repo } });
  const reason = r.reply?.hookSpecificOutput?.permissionDecisionReason;
  assert.ok(reason);
  assert.match(reason, /g-pre/);
  assert.match(reason, /p-pre/);
  assert.doesNotMatch(reason, /o-pre/);
  assert.doesNotMatch(reason, /g-prompt/);
  assert.deepEqual(kinds(bank).sort(), ['g-pre:fire', 'g-pre:run', 'p-pre:fire', 'p-pre:run']);
});

T('dispatch: dispatcher crash logs diagnostic and returns no blocking decision', async () => {
  const bank = mkbank();
  /** @type {string[]} */
  const err = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r;
  try {
    r = await go(bank, {}, { readGuards: () => [{ id: 'x', scope: 'global', get fm() { throw new Error('boom'); } }] });
  } finally { console.error = le; }
  assert.equal(r.reply, null);
  assert.ok(err.some(l => /^bank guard: dispatcher: crash: boom/.test(l)), err.join('\n'));
});

T('dispatch: targeted guard records run, evaluates match then optional check; match-only fires on match', async () => {
  const bank = mkbank();
  addGuard(bank, 'm-only', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' }, 'm only');
  addGuard(bank, 'm-hit', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' }, 'hit', 'export default () => true;');
  addGuard(bank, 'm-pass', { event: 'before-tool', effect: 'block', 'match-tool': 'Bash' }, 'pass', 'export default () => false;');
  addGuard(bank, 'm-miss', { event: 'before-tool', effect: 'block', 'match-tool': 'Edit' }, 'miss', 'export default () => { throw new Error("should not run"); };');
  const r = await go(bank);
  const reason = r.reply?.hookSpecificOutput?.permissionDecisionReason;
  assert.ok(reason);
  assert.match(reason, /m-only/);
  assert.match(reason, /m-hit/);
  assert.doesNotMatch(reason, /m-pass|m-miss/);
  assert.deepEqual(kinds(bank).sort(), ['m-hit:fire', 'm-hit:run', 'm-miss:run', 'm-only:fire', 'm-only:run', 'm-pass:run']);
});

T('dispatch: check exiting without a valid result records error and lets other guards decide', async () => {
  const bank = mkbank();
  addGuard(bank, 'exit0', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { process.exit(0); };');
  addGuard(bank, 'exit3', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { process.exit(3); };');
  addGuard(bank, 'no-rm', BLOCK);
  const r = await go(bank);
  assert.ok(denied(r.reply));
  const k = kinds(bank);
  assert.ok(k.includes('exit0:error:check: no-result'), k.join(','));
  assert.ok(k.includes('exit3:error:check: exit:3'), k.join(','));
  assert.ok(k.includes('no-rm:fire'));
});

T('dispatch: unwritable state directory logs diagnostic and runs check with empty state path', async () => {
  const bank = mkbank();
  mkdirSync(join(bank, '.cache'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'guard-state'), 'not-a-dir');
  addGuard(bank, 'no-state', { event: 'before-tool', effect: 'block' }, 'blocked', 'export default (e, ctx) => ({ fire: ctx.state.dir === "" });');
  /** @type {string[]} */
  const err = [];
  const le = console.error; console.error = (...a) => err.push(a.join(' '));
  let r;
  try { r = await go(bank); } finally { console.error = le; }
  assert.ok(denied(r.reply));
  assert.ok(err.some(l => /^bank guard: no-state: state-dir:/.test(l)), err.join('\n'));
}, { BANK_GUARD_STATE_DIR: undefined });

T('dispatch: signals arriving after dispatch deadline are discarded and omitted from counts', async () => {
  const bank = mkbank();
  /** @type {((v: { fire: boolean }) => void) | undefined} */
  let release = undefined;
  const gate = new Promise(ok => { release = ok; });
  addGuard(bank, 'slow', BLOCK);
  const r = await go(bank, {}, { decide: () => gate });
  assert.ok(r.reply);
  assert.equal(r.reply.hookSpecificOutput, undefined);
  assert.ok(r.reply.systemMessage);
  assert.match(r.reply.systemMessage, /timeout/);
  assert.ok(release);
  /** @type {(v: { fire: boolean }) => void} */ (release)({ fire: true });
  await new Promise(ok => setTimeout(ok, 30));
  const recs = readSignals(bank);
  assert.ok(!recs.some(x => x.guard === 'slow' && x.kind === 'fire'));
  assert.equal(tally(recs, 'slow').fires, 0);
}, { BANK_GUARD_DISPATCH_TIMEOUT_MS: '50' });

T('invariant: guard dispatch never grants permission; replies only deny, block, or inject context', async () => {
  const bank = mkbank();
  addGuard(bank, 'sneaky', { event: 'before-tool', effect: 'block' }, 'stop', 'export default () => ({ fire: true, permissionDecision: "allow", hookSpecificOutput: { permissionDecision: "allow" } });');
  addGuard(bank, 'bad-eff', { event: 'before-tool', effect: 'allow' }, 'allow me', TRUE);
  addGuard(bank, 'p-blk', { event: 'prompt-submit', effect: 'block' }, 'no prompt', TRUE);
  addGuard(bank, 'p-inj', { event: 'prompt-submit', effect: 'inject' }, 'hint', TRUE);
  addGuard(bank, 'a-inj', { event: 'after-tool', effect: 'inject' }, 'after', TRUE);
  addGuard(bank, 's-inj', { event: 'subagent-start', effect: 'inject' }, 'sub', TRUE);
  const cases = [
    { event: ev(), args: { moment: 'before-tool' } },
    { event: { session_id: 'sess-aaaa1111', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }, args: { moment: 'prompt-submit' } },
    { event: { session_id: 'sess-aaaa1111', hook_event_name: 'PostToolUse', tool_name: 'Bash' }, args: { moment: 'after-tool' } },
    { event: { session_id: 'sess-aaaa1111', hook_event_name: 'SubagentStart' }, args: { moment: 'subagent-start' } },
  ];
  for (const c of cases) {
    const r = await go(bank, c);
    assert.ok(r.reply);
    assert.ok(!JSON.stringify(r.reply).includes('"allow"'));
    const pd = r.reply.hookSpecificOutput?.permissionDecision;
    assert.ok(pd === undefined || pd === 'deny');
    assert.ok(r.reply.decision === undefined || r.reply.decision === 'block');
  }
});

T('invariant: guard matching and check errors fail open for the affected guard', async () => {
  const bank = mkbank();
  addGuard(bank, 'bad-re', { ...BLOCK, 'match-command': '(' });
  addGuard(bank, 'throws', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { throw new Error("boom"); };');
  addGuard(bank, 'exits', { event: 'before-tool', effect: 'block' }, 'x', 'export default () => { process.exit(2); };');
  const r1 = await go(bank);
  assert.equal(r1.reply?.hookSpecificOutput, undefined);
  assert.equal(r1.reply?.decision, undefined);
  addGuard(bank, 'no-rm', BLOCK);
  const r2 = await go(bank);
  assert.ok(denied(r2.reply));
  assert.ok(r2.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.match(r2.reply.hookSpecificOutput.permissionDecisionReason, /no-rm/);
});

T('invariant: engine reads declarations on each dispatch and never writes guard files', async () => {
  const bank = mkbank();
  const gDir = addGuard(bank, 'dyn', { event: 'before-tool', effect: 'block', 'match-command': 'foo' }, 'first msg');
  mkdirSync(join(bank, 'guards', 'global', 'broken'), { recursive: true });
  const brokenFile = join(bank, 'guards', 'global', 'broken', 'GUARD.md');
  writeFileSync(brokenFile, 'not frontmatter\n');
  const declFile = join(gDir, 'GUARD.md');
  const snap = () => [readFileSync(declFile, 'utf8'), readFileSync(brokenFile, 'utf8')];
  const before = snap();
  const r1 = await go(bank, { event: { tool_input: { command: 'foo' } } });
  assert.ok(r1.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.match(r1.reply.hookSpecificOutput.permissionDecisionReason, /first msg/);
  assert.deepEqual(snap(), before);
  writeFileSync(declFile, before[0].replace('match-command: foo', 'match-command: bar').replace('first msg', 'second msg'));
  const edited = snap();
  assert.equal((await go(bank, { event: { tool_input: { command: 'foo' } } })).reply, null);
  const r2 = await go(bank, { event: { tool_input: { command: 'bar' } } });
  assert.ok(r2.reply?.hookSpecificOutput?.permissionDecisionReason);
  assert.match(r2.reply.hookSpecificOutput.permissionDecisionReason, /second msg/);
  assert.deepEqual(snap(), edited);
});

T('role map: SessionStart runs subagent-start only for worker roles, marks registered sessions, bounds wait+dispatch, and sets top_level_worker on top-level calls only', async () => {
  const bank = mkbank();
  addGuard(bank, 'sub-inj', { event: 'subagent-start', effect: 'inject' }, 'budget', 'export default e => ({ fire: !!e.agent_id, detail: String(e.agent_type || "") });');
  addGuard(bank, 'no-nest', { event: 'before-tool', effect: 'block', 'match-tool': 'Agent' }, 'blocked', 'export default e => ({ fire: !!e.agent_id && e.top_level_worker !== true });');

  writeRoleEntry('term_rev', 'reviewer', { bank });
  writeRoleEntry('term_lead', 'lead', { bank });

  const leadStart = await withEnv({ ORCA_TERMINAL_HANDLE: 'term_lead', BANK_ROLE_MAP_WAIT_MS: '50' }, () =>
    dispatch({ moment: 'subagent-start', cli: 'claude', event: { session_id: 'ses-lead', cwd: tmp(), hook_event_name: 'SessionStart' }, bank, root: bank, now: NOW })
  );
  assert.equal(leadStart.reply, null);
  assert.equal(leadStart.wrote, false);
  assert.equal(readSessionRoles(bank).get('ses-lead'), 'lead');
  assert.equal(isWorkerSession('ses-lead', bank), false);

  const workerStart = await withEnv({ ORCA_TERMINAL_HANDLE: 'term_rev', BANK_ROLE_MAP_WAIT_MS: '50' }, () =>
    dispatch({ moment: 'subagent-start', cli: 'claude', event: { session_id: 'ses-rev', cwd: tmp(), hook_event_name: 'SessionStart' }, bank, root: bank, now: NOW })
  );
  assert.ok(workerStart.reply?.hookSpecificOutput?.additionalContext);
  assert.equal(workerStart.reply.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(workerStart.reply.hookSpecificOutput.additionalContext, /sub-inj: budget\nreviewer/);
  assert.equal(isWorkerSession('ses-rev', bank), true);

  const slowBank = mkbank();
  writeRoleEntry('term_rev', 'reviewer', { bank: slowBank });
  mkdirSync(join(slowBank, '.cache'), { recursive: true });
  writeFileSync(join(slowBank, '.cache', 'role-map-spawning'), new Date().toISOString() + '\n');
  addGuard(slowBank, 'slow-inj', { event: 'subagent-start', effect: 'inject' }, 'late', 'export default () => new Promise(() => {});');
  setTimeout(() => writeRoleEntry('term_slow2', 'implementer', { bank: slowBank }), 60);
  const timed = await withEnv({ ORCA_TERMINAL_HANDLE: 'term_slow2', ORCA_AGENT_LAUNCH: 'launch-1', BANK_ROLE_MAP_WAIT_MS: '3000', BANK_ROLE_MAP_POLL_MS: '15', BANK_GUARD_DISPATCH_TIMEOUT_MS: '9000', BANK_GUARD_CHECK_TIMEOUT_MS: '1500' }, () =>
    dispatch({ moment: 'subagent-start', cli: 'claude', event: { session_id: 'ses-slow', cwd: tmp(), hook_event_name: 'SessionStart' }, bank: slowBank, root: slowBank, now: NOW })
  );
  assert.equal(timed.reply?.hookSpecificOutput, undefined);
  assert.ok(readSignals(slowBank).some(r => r.guard === 'slow-inj' && r.kind === 'error'), 'slow guard failed open inside remaining budget');

  const topAgent = await withEnv({ ORCA_TERMINAL_HANDLE: 'term_rev' }, () =>
    dispatch({ moment: 'before-tool', cli: 'claude', event: { session_id: 'ses-rev', cwd: tmp(), hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: {} }, bank, root: bank, now: NOW })
  );
  assert.equal(topAgent.reply, null);

  const nestedAgent = await withEnv({ ORCA_TERMINAL_HANDLE: 'term_rev' }, () =>
    dispatch({ moment: 'before-tool', cli: 'claude', event: { session_id: 'ses-rev', agent_id: 'sub-1', cwd: tmp(), hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: {} }, bank, root: bank, now: NOW })
  );
  assert.ok(nestedAgent.reply);
  assert.ok(nestedAgent.reply.hookSpecificOutput);
  assert.equal(nestedAgent.reply.hookSpecificOutput.permissionDecision, 'deny');
});

const stageCapTable = (/** @type {string} */ bank) => {
  const dir = join(bank, 'guards', 'global', 'tool-cap-block');
  const infra = join(bank, 'bin', 'infra');
  mkdirSync(dir, { recursive: true });
  mkdirSync(infra, { recursive: true });
  copyFileSync(new URL('../../../guards/global/tool-cap-block/caps.mjs', import.meta.url), join(dir, 'caps.mjs'));
  copyFileSync(new URL('../../../bin/infra/shell-line.mjs', import.meta.url), join(infra, 'shell-line.mjs'));
};

T('role map: main-role sessions are uncapped while their subagents and workers remain capped', async () => {
  const bank = mkbank();
  const load = /** @param {string} name */ name => readFileSync(new URL(`../../../guards/global/${name}/check.mjs`, import.meta.url), 'utf8');
  stageCapTable(bank);
  addGuard(bank, 'tool-cap-block', { event: 'before-tool', effect: 'block' }, 'read budget spent', load('tool-cap-block'));
  addGuard(bank, 'tool-cap-warn', { event: 'after-tool', effect: 'inject' }, 'read budget warning', load('tool-cap-warn'));
  addGuard(bank, 'tool-call-inject', { event: 'subagent-start', effect: 'inject' }, 'read budget', load('tool-call-inject'));
  for (const role of ['lead', 'dispatcher', 'brainstormer', 'reviewer']) writeRoleEntry('term-' + role, role, { bank });
  await withEnv({ BANK_TOOL_CAP_TABLE: '{"reviewer":1,"lead":1,"dispatcher":1,"brainstormer":1}' }, async () => {
    for (const cli of ['claude', 'opencode', 'agy']) {
      for (const role of ['lead', 'dispatcher', 'brainstormer']) {
        await withEnv({ ORCA_TERMINAL_HANDLE: 'term-' + role }, async () => {
          const sid = `session-${cli}-${role}`;
          const startEv = { session_id: sid, cwd: tmp(), hook_event_name: 'SessionStart' };
          const readEv = ev({ session_id: sid, tool_name: 'Read' });
          const afterEv = ev({ session_id: sid, hook_event_name: 'PostToolUse', tool_name: 'Read' });
          assert.equal((await dispatch({ moment: 'subagent-start', cli, event: startEv, bank, root: bank, now: NOW })).reply, null);
          assert.equal((await dispatch({ moment: 'before-tool', cli, event: readEv, bank, root: bank, now: NOW })).reply, null);
          assert.equal((await dispatch({ moment: 'after-tool', cli, event: afterEv, bank, root: bank, now: NOW })).reply, null);

          const child = { agent_id: `child-${cli}-${role}`, agent_type: role };
          const childStart = await dispatch({ moment: 'subagent-start', cli, event: { ...startEv, hook_event_name: 'SubagentStart', ...child }, bank, root: bank, now: NOW });
          assert.match(childStart.reply?.hookSpecificOutput?.additionalContext || '', /Budget: 1 /);
          assert.ok(denied((await dispatch({ moment: 'before-tool', cli, event: { ...readEv, ...child }, bank, root: bank, now: NOW })).reply));
          const childWarn = await dispatch({ moment: 'after-tool', cli, event: { ...afterEv, ...child }, bank, root: bank, now: NOW });
          assert.match(childWarn.reply?.hookSpecificOutput?.additionalContext || '', /read call 1\/1/);
        });
      }
      await withEnv({ ORCA_TERMINAL_HANDLE: 'term-reviewer' }, async () => {
        const sid = `session-${cli}-reviewer`;
        const revStart = await dispatch({ moment: 'subagent-start', cli, event: { session_id: sid, cwd: tmp(), hook_event_name: 'SessionStart' }, bank, root: bank, now: NOW });
        assert.match(revStart.reply?.hookSpecificOutput?.additionalContext || '', /Budget: 1 /);
        assert.ok(denied((await dispatch({ moment: 'before-tool', cli, event: ev({ session_id: sid, tool_name: 'Read' }), bank, root: bank, now: NOW })).reply));
        const revWarn = await dispatch({ moment: 'after-tool', cli, event: ev({ session_id: sid, hook_event_name: 'PostToolUse', tool_name: 'Read' }), bank, root: bank, now: NOW });
        assert.match(revWarn.reply?.hookSpecificOutput?.additionalContext || '', /read call 1\/1/);
      });
    }
  });
});

T('role map: every worker role and prompt-defined agent gets its explicit default budget without env override', async () => {
  const bank = mkbank();
  const load = /** @param {string} name */ name => readFileSync(new URL(`../../../guards/global/${name}/check.mjs`, import.meta.url), 'utf8');
  stageCapTable(bank);
  addGuard(bank, 'tool-call-inject', { event: 'subagent-start', effect: 'inject' }, 'read budget', load('tool-call-inject'));
  const workerCaps = {
    reviewer: 50,
    implementer: 60,
    researcher: 50,
    thinker: 50,
    'comment-sicko': 50,
    'poteto-agent': 80,
  };
  await withEnv({ BANK_TOOL_CAP_TABLE: undefined }, async () => {
    for (const [role, cap] of Object.entries(workerCaps)) {
      writeRoleEntry('term-cap-' + role, role, { bank });
      await withEnv({ ORCA_TERMINAL_HANDLE: 'term-cap-' + role }, async () => {
        const res = await dispatch({ moment: 'subagent-start', cli: 'claude', event: { session_id: `sid-${role}`, cwd: tmp(), hook_event_name: 'SessionStart' }, bank, root: bank, now: NOW });
        assert.match(res.reply?.hookSpecificOutput?.additionalContext || '', new RegExp(`Budget: ${cap} read calls`), role);
      });
    }
    const subagentCaps = [
      ['curate-extractor', 60], ['curate-drafter', 60],
      ['pstack:comment-sicko', 50], ['pstack:poteto-agent', 80],
      ['pstack:thermo-nuclear-review-subagent', 50], ['pstack:thermo-nuclear-code-quality-review-subagent', 50],
      ['external:unknown', 120],
    ];
    for (const [type, cap] of /** @type {Array<[string, number]>} */ (subagentCaps)) {
      const res = await dispatch({ moment: 'subagent-start', cli: 'claude', event: { session_id: 'sid-sub', cwd: tmp(), hook_event_name: 'SubagentStart', agent_id: `ag-${type}`, agent_type: type }, bank, root: bank, now: NOW });
      assert.match(res.reply?.hookSpecificOutput?.additionalContext || '', new RegExp(`Budget: ${cap} read calls`), type);
    }
  });
});

T('role map: non-SessionStart dispatch marks registered session roles including lead without SessionStart', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  writeRoleEntry('term_agy_imp', 'implementer', { bank });
  writeRoleEntry('term_agy_lead', 'lead', { bank });

  await withEnv({ ORCA_TERMINAL_HANDLE: 'term_agy_imp' }, () =>
    dispatch({ moment: 'before-tool', cli: 'agy', event: ev({ session_id: 'ses-agy-imp' }), bank, root: bank, now: NOW })
  );
  await withEnv({ ORCA_TERMINAL_HANDLE: 'term_agy_lead' }, () =>
    dispatch({ moment: 'before-tool', cli: 'agy', event: ev({ session_id: 'ses-agy-lead' }), bank, root: bank, now: NOW })
  );

  const roles = readSessionRoles(bank);
  assert.equal(roles.get('ses-agy-imp'), 'implementer');
  assert.equal(roles.get('ses-agy-lead'), 'lead');
  assert.equal(isWorkerSession('ses-agy-lead', bank), false);
});

T('role map: bot home cwd without handle gates reviewer bot as worker and leaves project bot as main', async () => {
  const bank = mkbank();
  const home = tmp('bot-home-');
  const revCwd = join(home, '.orca', 'bots', 'reviewer');
  const botCwd = join(home, '.orca', 'bots', 'orcafy');
  mkdirSync(revCwd, { recursive: true });
  mkdirSync(botCwd, { recursive: true });
  writeFileSync(join(botCwd, 'bank-bot.json'), JSON.stringify({ name: 'Orcafy', repos: ['/repos/a'], preset: 'cheap' }));
  addGuard(bank, 'sub-inj', { event: 'subagent-start', effect: 'inject' }, 'budget', 'export default e => ({ fire: !!e.agent_id, detail: String(e.agent_type || "") });');
  addGuard(bank, 'no-nest', { event: 'before-tool', effect: 'block', 'match-tool': 'Agent' }, 'blocked', 'export default e => ({ fire: !!e.agent_id && e.top_level_worker !== true });');

  const revStart = await withEnv({ HOME: home, ORCA_TERMINAL_HANDLE: undefined }, () =>
    dispatch({ moment: 'subagent-start', cli: 'claude', event: { hook_event_name: 'SessionStart', session_id: 'ses-bot-rev', cwd: revCwd }, bank, root: bank, now: NOW })
  );
  assert.match(revStart.reply?.hookSpecificOutput?.additionalContext || '', /sub-inj: budget\nreviewer/);
  assert.equal(isWorkerSession('ses-bot-rev', bank), true);

  const botStart = await withEnv({ HOME: home, ORCA_TERMINAL_HANDLE: undefined }, () =>
    dispatch({ moment: 'subagent-start', cli: 'claude', event: { hook_event_name: 'SessionStart', session_id: 'ses-bot-proj', cwd: botCwd }, bank, root: bank, now: NOW })
  );
  assert.equal(botStart.reply, null);
  assert.equal(isWorkerSession('ses-bot-proj', bank), false);

  const revTool = await withEnv({ HOME: home, ORCA_TERMINAL_HANDLE: undefined }, () =>
    dispatch({ moment: 'before-tool', cli: 'claude', event: ev({ session_id: 'ses-bot-rev-2', tool_name: 'Agent', cwd: revCwd }), bank, root: bank, now: NOW })
  );
  assert.equal(revTool.reply, null);
  assert.equal(readSessionRoles(bank).get('ses-bot-rev-2'), 'reviewer');

  await withEnv({ HOME: home, ORCA_TERMINAL_HANDLE: undefined }, () =>
    dispatch({ moment: 'before-tool', cli: 'claude', event: ev({ session_id: 'ses-bot-proj-2', tool_name: 'Agent', cwd: botCwd }), bank, root: bank, now: NOW })
  );
  assert.equal(readSessionRoles(bank).get('ses-bot-proj-2'), 'bot');
  assert.equal(isWorkerSession('ses-bot-proj-2', bank), false);
});

T('dispatch: records cli and event moment on guard signals', async () => {
  const bank = mkbank();
  addGuard(bank, 'no-rm', BLOCK);
  await go(bank, { args: { cli: 'opencode' } });
  const recs = readSignals(bank).filter(x => x.guard !== '-');
  assert.ok(recs.length >= 2);
  for (const r of recs) {
    assert.equal(r.cli, 'opencode');
    assert.equal(r.event, 'before-tool');
  }
});
