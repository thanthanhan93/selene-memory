import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyHookSpec } from './agy-hooks.mjs';

test('agy hook spec wires the agy adapter on session, prompt, stop and tool events', () => {
  const spec = agyHookSpec();
  const cmd = 'node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/adapters/agy/bank.mjs"';
  const handler = { type: 'command', command: cmd };
  assert.deepEqual(spec, {
    SessionStart: [handler],
    PreInvocation: [handler],
    Stop: [handler],
    PreToolUse: [{ matcher: '*', hooks: [handler] }],
    PostToolUse: [{ matcher: '*', hooks: [handler] }],
  });
});
