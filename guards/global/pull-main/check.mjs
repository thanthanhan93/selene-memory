// Fires when the command line runs a PR merge; text that only mentions one passes.
// Imports node: builtins only.
import { commandsIn } from '../tool-cap-block/shell-line.mjs';

const MERGE_TEXT = /(?:^|[;&|])\s*(?:gh|gh-axi)\s+pr\s+merge\b/;

export default event => {
  try {
    const commands = commandsIn(String(event?.tool_input?.command || ''), String(event.cwd || process.cwd()));
    return { fire: commands.some(({ head, args, raw, here, inert }) => /^gh(?:-axi)?$/.test(head)
      ? args[0] === 'pr' && args[1] === 'merge'
      : !inert && [raw, here].some(t => MERGE_TEXT.test(t))) };
  } catch {
    return { fire: false };
  }
};
