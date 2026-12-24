// Owner of the tool-cap table and read rule: per-subagent-type read-call caps and what counts as a read, imported by tool-cap-block, tool-cap-warn and tool-call-inject.
// Imports node: builtins only.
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

export const isRead = event => ['Read', 'Grep'].includes(event.tool_name) || (event.tool_name === 'Bash' && /(?:^|[\s;&|()])(?:cat|grep|rg)(?=[\s;|&()]|$)/.test(event.tool_input?.command || ''));

export const capFor = type => {
  const keys = type ? [type, type.slice(type.lastIndexOf(':') + 1)] : [];
  let env = {};
  try { env = JSON.parse(process.env.BANK_TOOL_CAP_TABLE) || {}; } catch {}
  for (const table of [env, CAPS]) for (const k of keys) if (valid(table[k])) return table[k];
  return DEFAULT_CAP;
};
