import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmp } from '../../testkit.ts';
import { runBank, type RunBankResult } from '../../testkit/cli.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const KEPT = ['host-load-block', 'pull-main', 'tool-call-inject', 'tool-cap-block', 'tool-cap-warn'];
const TEST_HOME = tmp('guard-cli-home-');

const cli = (args: string[], { event, input, env = {}, bank = tmp('guard-cli-bank-'), cwd = ROOT }: { event?: Record<string, unknown>; input?: string; env?: Record<string, string>; bank?: string; cwd?: string } = {}) =>
  runBank(args, {
    cwd,
    env: { ...process.env, HOME: TEST_HOME, MEMORY_BANK: bank, ...env },
    input: input ?? (event === undefined ? '' : JSON.stringify(event)),
    stdinIsTerminal: false,
  });

const denyReason = (r: RunBankResult) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const reply = JSON.parse(r.stdout);
  assert.equal(reply.hookSpecificOutput.permissionDecision, 'deny');
  return reply.hookSpecificOutput.permissionDecisionReason;
};

const additionalContext = (r: RunBankResult) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const reply = JSON.parse(r.stdout);
  return reply.hookSpecificOutput.additionalContext;
};

const silentPass = (r: RunBankResult) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
};

test('guard run before-tool: host-load-block blocks a busy loop and passes a plain command', async () => {
  const busyLoop = ['for', '(;;)', '{}'].join('');
  const fire = await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], {
    event: { hook_event_name: 'PreToolUse', session_id: 's-host-fire', cwd: tmp(), tool_name: 'Bash', tool_input: { command: `node -e "${busyLoop}"` } },
  });
  assert.match(denyReason(fire), /^host-load-block: /);
  const pass = await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], {
    event: { hook_event_name: 'PreToolUse', session_id: 's-host-pass', cwd: tmp(), tool_name: 'Bash', tool_input: { command: 'node --test example.test.mjs' } },
  });
  silentPass(pass);
});

test('guard run after-tool: pull-main injects after a PR merge and passes a non-merge command', async () => {
  const fire = await cli(['guard', 'run', 'after-tool', '--cli', 'claude'], {
    event: { hook_event_name: 'PostToolUse', session_id: 's-pull-fire', cwd: tmp(), tool_name: 'Bash', tool_input: { command: 'gh pr merge 12 --squash' } },
  });
  assert.match(additionalContext(fire), /^pull-main: /);
  const pass = await cli(['guard', 'run', 'after-tool', '--cli', 'claude'], {
    event: { hook_event_name: 'PostToolUse', session_id: 's-pull-pass', cwd: tmp(), tool_name: 'Bash', tool_input: { command: 'gh pr view 12' } },
  });
  silentPass(pass);
});

test('guard run subagent-start: tool-call-inject injects the budget for a subagent and passes a main session', async () => {
  const fire = await cli(['guard', 'run', 'subagent-start', '--cli', 'claude'], {
    event: { hook_event_name: 'SubagentStart', session_id: 's-sub-fire', cwd: tmp(), agent_id: 'agent-1', agent_type: 'reviewer' },
  });
  assert.match(additionalContext(fire), /^tool-call-inject: /);
  const pass = await cli(['guard', 'run', 'subagent-start', '--cli', 'claude'], {
    event: { hook_event_name: 'SubagentStart', session_id: 's-sub-pass', cwd: tmp() },
  });
  silentPass(pass);
});

test('guard run before-tool: tool-cap-block blocks at the cap and passes below it', async () => {
  const fire = await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], {
    env: { BANK_TOOL_CAP_TABLE: '{"probe":1}' },
    event: { hook_event_name: 'PreToolUse', session_id: 's-cap-fire', cwd: tmp(), agent_id: 'ag-cap-fire', agent_type: 'probe', tool_name: 'Read', tool_input: {} },
  });
  assert.match(denyReason(fire), /^tool-cap-block: /);
  const pass = await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], {
    env: { BANK_TOOL_CAP_TABLE: '{"probe":2}' },
    event: { hook_event_name: 'PreToolUse', session_id: 's-cap-pass', cwd: tmp(), agent_id: 'ag-cap-pass', agent_type: 'probe', tool_name: 'Read', tool_input: {} },
  });
  silentPass(pass);
});

test('guard run after-tool: tool-cap-warn injects at 80 percent and passes below it', async () => {
  const fire = await cli(['guard', 'run', 'after-tool', '--cli', 'claude'], {
    env: { BANK_TOOL_CAP_TABLE: '{"probe":1}' },
    event: { hook_event_name: 'PostToolUse', session_id: 's-warn-fire', cwd: tmp(), agent_id: 'ag-warn-fire', agent_type: 'probe', tool_name: 'Read', tool_input: {} },
  });
  assert.match(additionalContext(fire), /^tool-cap-warn: /);
  const pass = await cli(['guard', 'run', 'after-tool', '--cli', 'claude'], {
    env: { BANK_TOOL_CAP_TABLE: '{"probe":10}' },
    event: { hook_event_name: 'PostToolUse', session_id: 's-warn-pass', cwd: tmp(), agent_id: 'ag-warn-pass', agent_type: 'probe', tool_name: 'Read', tool_input: {} },
  });
  silentPass(pass);
});

test('guard list lists the five kept guards, show prints one, unknown id and subcommand exit 2', async () => {
  const bank = tmp('guard-cli-bank-');
  const list = await cli(['guard', 'list'], { bank });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^id +scope +effect +runs/);
  for (const id of KEPT) assert.ok(list.stdout.includes(id), id);
  const show = await cli(['guard', 'show', 'tool-cap-block'], { bank });
  assert.equal(show.status, 0, show.stderr);
  assert.ok(show.stdout.startsWith('id: tool-cap-block\n'), show.stdout);
  const missing = await cli(['guard', 'show', 'nope'], { bank });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /bank: guard show: unknown guard nope/);
  const bogus = await cli(['guard', 'bogus'], { bank });
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /usage: bank guard <run\|list\|show> \.\.\./);
});

test('guard run exits 0 silent on invalid stdin, non-object JSON, or an invalid moment', async () => {
  silentPass(await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], { input: 'not json' }));
  silentPass(await cli(['guard', 'run', 'before-tool', '--cli', 'claude'], { input: '[]' }));
  silentPass(await cli(['guard', 'run', 'bogus', '--cli', 'claude'], {
    event: { hook_event_name: 'PreToolUse', session_id: 's-bogus', cwd: tmp(), tool_name: 'Bash', tool_input: { command: 'echo ok' } },
  }));
});
