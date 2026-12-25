// Fires when the command line runs a PR merge; text that only mentions one passes.
// Imports node: builtins only.
import { commandsIn } from '../tool-cap-block/shell-line.mjs';

const MERGE_TEXT = /(?:^|[;&|])\s*(?:gh|gh-axi)\s+pr\s+merge\b/;

export default event => ({
  fire: commandsIn(String(event?.tool_input?.command || ''), String(event?.cwd || process.cwd()))
    .some(({ words, text, inert }) => /^gh(?:-axi)? pr merge$/.test(words.slice(0, 3).join(' ')) || (!inert && MERGE_TEXT.test(text))),
});
