import { commandsIn } from '../../../bin/infra/shell-line.ts';
import type { CheckResult, HookEvent } from '../tool-cap-block/caps.ts';

const MERGE_TEXT = /(?:^|[;&|])\s*(?:gh|gh-axi)\s+pr\s+merge\b/;

export default (event: HookEvent): CheckResult => ({
  fire: commandsIn(String(event?.tool_input?.command || ''), String(event?.cwd || process.cwd()))
    .some(({ words, text, inert }) => /^gh(?:-axi)? pr merge$/.test(words.slice(0, 3).join(' ')) || (!inert && MERGE_TEXT.test(text))),
});
