import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { agyHooksFile, agyHookSpec } from './agy-hooks.mjs';

test('agy hooks file lives under the home .gemini config directory', () => {
  assert.equal(agyHooksFile('/home/u'), join('/home/u', '.gemini', 'config', 'hooks.json'));
});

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
