// agy hook install entity: owns the agy hooks.json path and handler spec; untargeted events take flat handler lists, tool events take matcher groups (agy docs hooks.md "Supported Event Types").
import { join } from 'node:path';

export const AGY_HOOK_KEY = 'luna-bank';
/** @param {string} home */
export const agyHooksFile = home => join(home, '.gemini', 'config', 'hooks.json');

export function agyHookSpec() {
  const handler = { type: 'command', command: 'node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/adapters/agy/bank.mjs"' };
  const tool = [{ matcher: '*', hooks: [handler] }];
  return { SessionStart: [handler], PreInvocation: [handler], Stop: [handler], PreToolUse: tool, PostToolUse: tool };
}
