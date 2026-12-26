import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { SCRIPT } from '../../testkit.mjs';

/** @param {string | Record<string, unknown>} input */
const hook = input => {
  const r = spawnSync('node', [SCRIPT, 'agent-isolation'], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
  assert.equal(r.status, 0);
  return r.stdout;
};

test('agent-isolation: strips isolation when the brief names an item worktree, keeps every other field', () => {
  const out = hook({
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_input: {
      subagent_type: 'general-purpose',
      isolation: 'worktree',
      description: 'Implement project link primitive',
      prompt: 'Work directly in /repo/.worktrees/fix-x-1110, no isolation. Implement ONLY Task 2.',
    },
  });
  const o = JSON.parse(out);
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.deepEqual(o.hookSpecificOutput.updatedInput, {
    subagent_type: 'general-purpose',
    description: 'Implement project link primitive',
    prompt: 'Work directly in /repo/.worktrees/fix-x-1110, no isolation. Implement ONLY Task 2.',
  });
});

test('agent-isolation: passes through throwaway probes, other tools, clean calls and bad json', () => {
  assert.equal(hook({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', isolation: 'worktree', prompt: 'Throwaway probe: refactor scratch files and report.' } }), '');
  assert.equal(hook({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { prompt: 'Work in .worktrees/x-1110' } }), '');
  assert.equal(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { isolation: 'worktree', command: 'ls .worktrees/x-1110' } }), '');
  assert.equal(hook('{bad json'), '');
});

test('agent-isolation: strips isolation for read-only and implementer tiers even without an item path', () => {
  for (const type of ['Explore', 'researcher', 'thinker', 'reviewer', 'luna-bank:implementer']) {
    const out = hook({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: type, isolation: 'worktree', prompt: 'Investigate the failure with no item path.' } });
    const o = JSON.parse(out);
    assert.equal(o.hookSpecificOutput.updatedInput.isolation, undefined, `${type}: isolation stripped`);
    assert.equal(o.hookSpecificOutput.updatedInput.prompt, 'Investigate the failure with no item path.');
  }
});

test('agent-isolation: strips isolation for every framework worker role, incl. poteto-agent, comment-sicko, reviewer', () => {
  for (const type of ['luna-bank:poteto-agent', 'luna-bank:comment-sicko', 'luna-bank:reviewer']) {
    const out = hook({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: type, isolation: 'worktree', prompt: 'Do the work with no item path.' } });
    assert.equal(JSON.parse(out).hookSpecificOutput.updatedInput.isolation, undefined, `${type}: isolation stripped`);
  }
});
