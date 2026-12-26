import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCRIPT, tmp, mkrepo, g } from './testkit.mjs';
import { spawnProc } from './testkit/proc.mjs';
import { TEST_ORCA_TIMEOUT_MS } from './testkit/env.mjs';
import { readActions } from './entity/action-ledger.mjs';

const LATE_MS = Number(process.env.BANK_TEST_LATE_MS ?? 300);
const LIMIT_MS = Number(process.env.BANK_TEST_CHILD_MS ?? 30000);
const LARGE_BYTES = 200 * 1024;
const BUSY_LOOP = ['for', '(;;)', '{}'].join('');
const PROJECT = 'demo-proj';

/** @param {string} bank @param {Record<string, string>} [extra] @returns {NodeJS.ProcessEnv} */
function childEnv(bank, extra = {}) {
  const stubs = join(tmp('hook-stubs-'), 'bin');
  mkdirSync(stubs, { recursive: true });
  for (const name of ['orca', 'gh']) writeFileSync(join(stubs, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return { PATH: `${stubs}:${process.env.PATH}`, HOME: tmp('hook-home-'), TMPDIR: tmp('hook-tmp-'), MEMORY_BANK: bank, BANK_ORCA_TIMEOUT_MS: TEST_ORCA_TIMEOUT_MS, ...extra };
}

/** @param {import('node:test').TestContext} t @param {string[]} args @param {{ env: NodeJS.ProcessEnv, cwd: string, input?: string, delayMs?: number }} o */
const runBank = (t, args, { env, cwd, input, delayMs }) =>
  spawnProc(process.execPath, [SCRIPT, ...args], { env, cwd, t, input, inputDelayMs: delayMs, limitMs: LIMIT_MS }).done;

/** @param {{ code: number | null, signal: NodeJS.Signals | null, out: string, err: string }} r */
const exitedClean = r => assert.equal(r.code, 0, `exit ${r.code} signal ${r.signal} stderr: ${r.err.slice(0, 300)}`);

/** @param {string} out */
const decision = out => JSON.parse(out).hookSpecificOutput;

const SHAPES = /** @type {const} */ ({
  small: { padBytes: 0, delayMs: 0 },
  large: { padBytes: LARGE_BYTES, delayMs: 0 },
  late: { padBytes: 0, delayMs: LATE_MS },
});

const agentEvent = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', isolation: 'worktree', description: 'Implement a probe', prompt: 'Work directly in /repo/.worktrees/fix-x-1110, no isolation. Implement the probe.' } };

/** @typedef {{ bank: string, cwd: string, env: NodeJS.ProcessEnv }} Box */
/** @typedef {{ args: string[], event: (box: Box) => Record<string, unknown>, check: (r: { out: string }, box: Box) => void }} Hook */

/** @returns {Box} */
function box() {
  const bank = tmp('hook-bank-');
  const cwd = mkrepo(PROJECT, 'main');
  return { bank, cwd, env: childEnv(bank) };
}

/** @type {Record<string, Hook>} */
const HOOKS = {
  'git-guard': {
    args: ['git-guard'],
    event: ({ cwd }) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git checkout -b probe' }, cwd }),
    check: ({ out }) => {
      assert.equal(decision(out).permissionDecision, 'deny');
      assert.match(decision(out).permissionDecisionReason, /main checkout stays on main/);
    },
  },
  'agent-isolation': {
    args: ['agent-isolation'],
    event: () => agentEvent,
    check: ({ out }) => assert.equal(decision(out).updatedInput.isolation, undefined),
  },
  'context-check': {
    args: ['context-check'],
    event: () => ({ hook_event_name: 'UserPromptSubmit', session_id: 'ctx-stdin-probe', tokens: 205000 }),
    check: ({ out }) => assert.match(decision(out).additionalContext, /Context 205k tokens/),
  },
  'guard run': {
    args: ['guard', 'run', 'before-tool', '--cli', 'claude'],
    event: ({ cwd }) => ({ hook_event_name: 'PreToolUse', session_id: 'guard-stdin-probe', cwd, tool_name: 'Bash', tool_input: { command: `node -e "${BUSY_LOOP}"` } }),
    check: ({ out }) => {
      assert.equal(decision(out).permissionDecision, 'deny');
      assert.match(decision(out).permissionDecisionReason, /^host-load-block: /);
    },
  },
  'ledger-hook': {
    args: ['ledger-hook', '--cli', 'claude'],
    event: ({ cwd }) => ({
      hook_event_name: 'PostToolUse',
      session_id: 'ledger-stdin-probe',
      cwd,
      tool_name: 'Agent',
      tool_input: { subagent_type: 'implementer', prompt: 'do work' },
      tool_response: { agentId: 'child-stdin-1', status: 'async_launched' },
    }),
    check: (_r, { bank }) => assert.equal(readActions({ project: PROJECT, bank }).length, 1),
  },
};

for (const [name, hook] of Object.entries(HOOKS)) {
  for (const [shape, { padBytes, delayMs }] of Object.entries(SHAPES)) {
    test(`${name}: reads its whole stdin (${shape})`, async t => {
      const b = box();
      const base = hook.event(b);
      const event = padBytes ? { ...base, pad: 'x'.repeat(padBytes) } : base;
      const r = await runBank(t, hook.args, { env: b.env, cwd: b.cwd, input: JSON.stringify(event), delayMs });
      exitedClean(r);
      hook.check(r, b);
    });
  }
}

/** @param {string[]} argv */
const ptyArgv = argv => (process.platform === 'darwin' ? ['-q', '/dev/null', ...argv] : ['-qec', argv.map(a => `'${a}'`).join(' '), '/dev/null']);

const TTY_USAGE = ['git-guard', 'context-check', 'agent-isolation'];
const TTY_SILENT = { 'guard run': ['guard', 'run', 'before-tool', '--cli', 'claude'], 'ledger-hook': ['ledger-hook', '--cli', 'claude'] };

/** @type {[string, string[]][]} */
const TTY_CASES = [...TTY_USAGE.map(n => /** @type {[string, string[]]} */ ([n, [n]])), ...Object.entries(TTY_SILENT)];
for (const [name, args] of TTY_CASES) {
  test(`${name}: on a terminal it ends at once with usage text or silently`, async t => {
    const probe = spawnSync('script', ['-q', '/dev/null', 'true'], { stdio: 'ignore' });
    if (probe.error) return t.skip('no script(1) to make a pseudo-terminal');
    const bank = tmp('hook-bank-');
    const r = await spawnProc('script', ptyArgv([process.execPath, SCRIPT, ...args]), { env: childEnv(bank), cwd: bank, t, limitMs: LIMIT_MS }).done;
    const shown = r.out.replaceAll('^D', '').replace(/[^\p{L}\p{N}]/gu, '');
    if (TTY_USAGE.includes(name)) {
      assert.equal(r.code, 2, `exit ${r.code} signal ${r.signal}`);
      assert.match(r.out, new RegExp(`usage: bank ${name} \\(reads JSON from stdin\\)`));
    } else {
      assert.equal(r.code, 0, `exit ${r.code} signal ${r.signal}`);
      assert.equal(shown, '');
    }
  });
}

/** @param {Box & { absent: string }} b */
function assertNoBankYet(b) {
  assert.equal(existsSync(b.absent), false, `a hook created ${b.absent}`);
}

/** @param {{ absent: string, env: NodeJS.ProcessEnv }} b */
function assertCloneWorks({ absent, env }) {
  const check = spawnSync(process.execPath, [SCRIPT, 'check'], { env, encoding: 'utf8' });
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /no bank at/);
  const source = mkrepo('bank-source', 'main');
  const clone = spawnSync('git', ['clone', '-q', source, absent], { env, encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  assert.equal(existsSync(join(absent, '.git')), true);
}

/** @param {Record<string, string>} [extra] */
function absentBox(extra = {}) {
  const absent = join(tmp('hook-absent-'), 'bank');
  const cwd = mkrepo(PROJECT, 'main');
  const wt = join(tmp('hook-wt-'), 'wt');
  g(cwd, 'worktree', 'add', '-q', wt, '-b', 'feat-probe');
  return { absent, bank: absent, cwd, wt, env: childEnv(absent, extra) };
}

test('guard run with no bank folder writes nothing, still denies, and leaves the path free to clone', async t => {
  const b = absentBox({ BANK_TOOL_CAP_TABLE: '{"probe":1}' });
  /** @param {Record<string, unknown>} event */
  const send = event => runBank(t, ['guard', 'run', 'before-tool', '--cli', 'claude'], { env: b.env, cwd: b.cwd, input: JSON.stringify(event) });
  const busy = await send({ hook_event_name: 'PreToolUse', session_id: 'nb-busy', cwd: b.cwd, tool_name: 'Bash', tool_input: { command: `node -e "${BUSY_LOOP}"` } });
  exitedClean(busy);
  assert.equal(decision(busy.out).permissionDecision, 'deny');
  assertNoBankYet(b);
  const capped = await send({ hook_event_name: 'PreToolUse', session_id: 'nb-cap', cwd: b.cwd, agent_id: 'ag-nb-cap', agent_type: 'probe', tool_name: 'Read', tool_input: {} });
  exitedClean(capped);
  assert.equal(decision(capped.out).permissionDecision, 'deny');
  assertNoBankYet(b);
  const plain = await send({ hook_event_name: 'PreToolUse', session_id: 'nb-plain', cwd: b.cwd, tool_name: 'Bash', tool_input: { command: 'ls' } });
  exitedClean(plain);
  assert.equal(plain.out, '');
  assertNoBankYet(b);
  assertCloneWorks(b);
});

test('ledger-hook with no bank folder reaches every write path and writes nothing', async t => {
  const b = absentBox();
  const spec = '--spec "Read prompts/agents/reviewer.md"';
  const events = {
    'worker-start before': { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${b.wt} ${spec} --json` } },
    'worker-start after (role entry)': {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${b.wt} ${spec} --json` },
      tool_response: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_nb1', terminal: 'term_nb_1' } }),
    },
    'agent launch (launch entry)': {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `orca agent launch --agent claude --worktree path:${b.wt} --json` },
      tool_response: JSON.stringify({ ok: true, result: { outcome: { handle: 'term_nb_2' } } }),
    },
    'subagent dispatch (ledger row)': {
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: { subagent_type: 'implementer', prompt: 'do work' },
      tool_response: { agentId: 'child-nb-1', status: 'async_launched' },
    },
    'worker_done (ledger lock)': {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'orca orchestration send --from term_nb_1 --type worker_done --subject "Done" --body "COMMIT: abc1234" --dispatch-id ctx_nb1 --outcome succeeded' },
      tool_response: '{"ok":true}',
    },
  };
  for (const [label, event] of Object.entries(events)) {
    const r = await runBank(t, ['ledger-hook', '--cli', 'claude'], { env: b.env, cwd: b.cwd, input: JSON.stringify({ session_id: 'nb-ledger', cwd: b.cwd, ...event }) });
    exitedClean(r);
    assert.equal(r.err, '', label);
    assertNoBankYet(b);
  }
  assertCloneWorks(b);
});

test('context-check with no bank folder reaches its write paths and writes nothing', async t => {
  const b = absentBox({ ORCA_TERMINAL_HANDLE: 'term_nb_ctx' });
  const events = {
    'lead kickoff': { hook_event_name: 'UserPromptSubmit', session_id: 'nb-ctx-lead', cwd: b.cwd, prompt: '/lead probe-item', tokens: 10 },
    'turn nudge': { hook_event_name: 'UserPromptSubmit', session_id: 'nb-ctx-turn', cwd: b.cwd, tokens: 10 },
    'stop warning': { hook_event_name: 'Stop', session_id: 'nb-ctx-stop', cwd: b.cwd, stop_hook_active: true, tokens: 205000 },
    'pre-compact': { hook_event_name: 'PreCompact', session_id: 'nb-ctx-compact', cwd: b.cwd },
  };
  for (const [label, event] of Object.entries(events)) {
    const r = await runBank(t, ['context-check'], { env: b.env, cwd: b.cwd, input: JSON.stringify(event) });
    exitedClean(r);
    assertNoBankYet(b);
    assert.ok(r.err === '', `${label}: ${r.err}`);
  }
  assertCloneWorks(b);
});
