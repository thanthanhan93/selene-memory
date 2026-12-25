// Owner of the tool-cap table and read rule: per-subagent-type read-call caps and what counts as a read, imported by tool-cap-block, tool-cap-warn and tool-call-inject.
// Imports node: builtins only.
import { commandsIn } from './shell-line.mjs';

export const CAPS = {
  researcher: 50,
  self: 60,
  research: 50,
  Explore: 50,
  implementer: 60,
  'general-purpose': 80,
  'curate-drafter': 60,
  'curate-extractor': 60,
  'poteto-agent': 80,
  'pstack:poteto-agent': 80,
  reviewer: 50,
  thinker: 50,
  'comment-sicko': 50,
  'thermo-nuclear-review-subagent': 50,
  'thermo-nuclear-code-quality-review-subagent': 50,
};
export const DEFAULT_CAP = 120;

const valid = n => Number.isInteger(n) && n > 0;

const READ_TEXT = /(?:^|[\s;&|()])(?:cat|grep|rg)(?=[\s;|&()]|$)/;
const PATTERN_OPTION = /^(?:-\w*[ef]|--regexp(?:=.*)?|--file(?:=.*)?|--files)$/;
const VALUE_OPTION = {
  cat: /^$/,
  grep: /^(?:-\w*[ABCDdefm]|--(?:regexp|file|context|after-context|before-context|max-count|include|exclude|exclude-dir|label))$/,
  rg: /^(?:-\w*[ABCEMTdefgjmrt]|--(?:regexp|file|context|after-context|before-context|max-count|max-columns|max-depth|glob|iglob|type|type-not|replace|threads|encoding|sort|sortr|pre))$/,
};

/** True when a cat, grep or rg command reads files rather than its piped or inline input.
 * @param {import('./shell-line.mjs').Command} command */
function readsFiles({ head, args, stdin }) {
  if (stdin === 'args' || stdin === 'file') return true;
  const end = args.indexOf('--');
  const operands = args.filter((a, k) => end >= 0 && k > end ? true : (a === '-' || !a.startsWith('-')) && !VALUE_OPTION[head].test(args[k - 1] ?? '-'));
  const files = operands.slice(head === 'cat' || args.some(a => PATTERN_OPTION.test(a)) ? 0 : 1).filter(a => a !== '-');
  if (files.length) return true;
  return head === 'rg' ? !stdin : head === 'grep' && args.some(a => /^(?:-\w*[rR]\w*|--(?:dereference-)?recursive)$/.test(a));
}

/** @param {import('./shell-line.mjs').Command} command */
const countsAsRead = command => {
  if (Object.hasOwn(VALUE_OPTION, command.head)) return readsFiles(command);
  return (command.head === 'git' && command.verb === 'grep') || (!command.inert && READ_TEXT.test(command.raw + '\n' + command.here));
};

export const isRead = event => ['Read', 'Grep'].includes(event.tool_name)
  || (event.tool_name === 'Bash' && /\b(?:cat|grep|rg)\b/.test(event.tool_input?.command || '') && commandsIn(event.tool_input.command, event.cwd || process.cwd()).some(countsAsRead));

export const capFor = type => {
  const keys = type ? [type, type.slice(type.lastIndexOf(':') + 1)] : [];
  let env = {};
  try { env = JSON.parse(process.env.BANK_TOOL_CAP_TABLE) || {}; } catch {}
  for (const table of [env, CAPS]) for (const k of keys) if (valid(table[k])) return table[k];
  return DEFAULT_CAP;
};
