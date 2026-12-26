import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../../bin/registry.ts';
import { readRoleEntry, writeRoleEntry } from '../../bin/entity/role-map.ts';
import { ledgerSandbox, readLedger } from '../test-helpers.ts';

// adapters/claude/fixtures/Stop.json and the UserPromptSubmit and PostToolUse Agent events in this file were not recorded from the Claude CLI; they follow the Claude Code hook input shape.

interface HookEntry { command: string; timeout?: number }
interface HookGroup { hooks: HookEntry[] }
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const hooks: Record<string, HookGroup[]> = JSON.parse(readFileSync(new URL('../../hooks/hooks.json', import.meta.url), 'utf8')).hooks;
const hookGroups: HookGroup[][] = Object.values(hooks);
const commands = hookGroups.flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command)));
const bankArgs = commands.map(command => {
  const m = command.match(/bin\/bank\.ts"\s+(.+)$/);
  assert.ok(m, command);
  return m[1].trim();
});

test('hooks.json wires only repo commands and no dropped PoC commands; timeouts are at least twice guard_dispatch_ms', () => {
  const names = new Set(COMMANDS.map(c => c.name));
  for (const args of bankArgs) {
    const first = args.split(/\s+/)[0];
    assert.ok(names.has(first), `unknown command in hooks.json: ${args}`);
  }
  for (const dropped of ['skills-sync', 'curate-bg', 'audit', 'log-stub', 'log-sweep', 'tool-event']) {
    assert.equal(bankArgs.some(a => a === dropped || a.startsWith(`${dropped} `)), false, dropped);
  }
  const guardDispatchMs = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8')).timeouts.guard_dispatch_ms.default;
  for (const groups of hookGroups) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        if (hook.timeout !== undefined) assert.ok(hook.timeout * 1000 >= 2 * guardDispatchMs, hook.command);
      }
    }
  }
});

test('Stop: the hooks.json ledger-hook command records a top-level reviewer session review once with meta.via session', () => {
  const commandsForStop = hooks.Stop.flatMap(g => g.hooks.map(h => h.command)).filter(c => /\bledger-hook\b/.test(c));
  assert.equal(commandsForStop.length, 1);
  const { bank, wt, proj, env } = ledgerSandbox('claude-stop-');
  writeRoleEntry('term_rev_claude', 'reviewer', { bank });
  const input = JSON.parse(readFileSync(new URL('./fixtures/Stop.json', import.meta.url), 'utf8'));
  input.session_id = 'ses_demo_claude_stop_1';
  input.cwd = wt;
  const r = spawnSync('/bin/sh', ['-c', commandsForStop[0]], {
    cwd: wt,
    env: { ...env, MEMORY_BANK: bank, BANK_FRAMEWORK: ROOT, ORCA_TERMINAL_HANDLE: 'term_rev_claude' },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const rows = readLedger(bank, proj).filter(row => row.action === 'review');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cli, 'claude');
  assert.equal(rows[0].session, 'ses_demo_claude_stop_1');
  assert.equal(rows[0].role, 'reviewer');
  assert.equal(rows[0].meta?.via, 'session');
  assert.equal(rows[0].meta?.child_session, null);
  assert.equal(rows[0].meta?.dispatch_id, null);
  assert.equal(rows[0].meta?.verdict, 'APPROVE');
  assert.equal(rows[0].meta?.range, '1111111..2222222');
});

test('bot worker-start in script, loop and background forms plus /lead prompt records exactly one lead row', () => {
  const commandsForPrompt = hooks.UserPromptSubmit.flatMap(g => g.hooks.map(h => h.command)).filter(c => /\bledger-hook\b/.test(c));
  const commandsForPost = hooks.PostToolUse.flatMap(g => g.hooks.map(h => h.command)).filter(c => /\bledger-hook\b/.test(c));
  assert.equal(commandsForPrompt.length, 1);
  assert.equal(commandsForPost.length, 1);
  const kickoff = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  for (const form of ['script', 'loop', 'background']) {
    const { root, bank, wt, proj, env } = ledgerSandbox(`claude-lead-${form}-`);
    const handle = `term_claude_lead_${form}`;
    const session = `ses_claude_lead_${form}`;
    const workerStart = `orca orchestration worker-start --agent claude --worktree path:${wt} --spec ${JSON.stringify(kickoff)} --terminal ${handle} --json`;
    const scriptFile = join(root, 'start-lead.sh');
    writeFileSync(scriptFile, `#!/bin/sh\n${workerStart}\n`);
    const command = form === 'script' ? `sh ${scriptFile}` : form === 'loop' ? `for i in 1; do ${workerStart}; done` : `${workerStart} &`;
    const runEnv = { ...env, MEMORY_BANK: bank, BANK_FRAMEWORK: ROOT, ORCA_TERMINAL_HANDLE: handle };
    const post = spawnSync('/bin/sh', ['-c', commandsForPost[0]], {
      cwd: wt,
      env: runEnv,
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: `ses_bot_${form}`,
        cwd: wt,
        tool_name: 'Bash',
        tool_input: { command },
        tool_response: JSON.stringify({ ok: true, result: { dispatchId: `ctx_claude_${form}`, terminal: handle } }),
      }),
      encoding: 'utf8',
    });
    assert.equal(post.status, 0, post.stderr);
    assert.equal(readLedger(bank, proj).filter(row => row.action === 'lead').length, 0, `${form}: worker-start writes no lead row`);
    const prompt = spawnSync('/bin/sh', ['-c', commandsForPrompt[0]], {
      cwd: wt,
      env: runEnv,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: wt, prompt: kickoff }),
      encoding: 'utf8',
    });
    assert.equal(prompt.status, 0, prompt.stderr);
    const rows = readLedger(bank, proj);
    const leads = rows.filter(row => row.action === 'lead');
    assert.equal(leads.length, 1, form);
    assert.equal(leads[0].cli, 'claude', form);
    assert.equal(leads[0].actor, handle, form);
    assert.equal(leads[0].session, session, form);
    assert.equal(leads[0].role, 'lead', form);
    assert.equal(leads[0].item, 'feat-ledger', form);
    assert.equal(leads[0].detail, 'via=prompt', form);
    assert.deepEqual(leads[0].meta, { via: 'prompt' }, form);
    const dispatchRows = rows.filter(row => row.action === 'dispatch');
    assert.equal(dispatchRows.length, form === 'script' ? 0 : 1, form);
    assert.ok(dispatchRows.every(row => row.role === 'lead'), form);
    assert.equal(readRoleEntry(handle, bank)?.role, 'lead', form);
    assert.equal(readRoleEntry(handle, bank)?.item, 'feat-ledger', form);
  }
});

test('PostToolUse Agent: a Claude subagent call with a model records one subagent with its real model', () => {
  const commandsForPost = hooks.PostToolUse.flatMap(g => g.hooks.map(h => h.command)).filter(c => /\bledger-hook\b/.test(c));
  assert.equal(commandsForPost.length, 1);
  const { bank, wt, proj, env } = ledgerSandbox('claude-model-');
  const input = {
    hook_event_name: 'PostToolUse',
    session_id: 'ses_claude_model_1',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'implementer', model: 'haiku', effort: 'low', prompt: 'do work' },
    tool_response: { agentId: 'child_claude_model_1', resolvedModel: 'role-fast', status: 'async_launched' },
  };
  const r = spawnSync('/bin/sh', ['-c', commandsForPost[0]], {
    cwd: wt,
    env: { ...env, MEMORY_BANK: bank, BANK_FRAMEWORK: ROOT, ORCA_TERMINAL_HANDLE: '' },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const dispatches = readLedger(bank, proj).filter(row => row.action === 'dispatch' && row.meta?.child_session === 'child_claude_model_1');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].role, 'implementer');
  assert.equal(dispatches[0].meta?.model, 'haiku');
  assert.equal(dispatches[0].meta?.resolved_model, 'role-fast');
  assert.match(dispatches[0].detail, /model=haiku/);
  assert.doesNotMatch(dispatches[0].detail, /model=inherit/);
});
