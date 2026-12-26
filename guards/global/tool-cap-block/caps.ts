import { commandsIn } from '../../../bin/infra/shell-line.ts';
import type { Command } from '../../../bin/infra/shell-line.ts';

export interface ToolInput {
  command?: string;
}

export interface HookEvent {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_input?: ToolInput;
  cwd?: string;
}

export interface GuardCtx {
  state?: { dir?: string };
}

export interface CheckResult {
  fire: boolean;
  detail?: string;
}

export const CAPS: Record<string, number> = {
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

const valid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

const READ_TEXT = /(?:^|[\s;&|()])(?:cat|grep|rg)(?=[\s;|&()]|$)/;

const readsFile = ({ words: [head, ...args], text, inert, stdin }: Command): boolean => {
  if (!inert || (head === 'git' && args[0] === 'grep')) return READ_TEXT.test(text);
  if (head === 'cat') return stdin === 'file' || args.some(a => !a.startsWith('-'));
  if (head !== 'grep' && head !== 'rg') return false;
  const operands = args.filter((a, k) => !a.startsWith('-') && !/^-\w*[ABCgmt]$/.test(args[k - 1]));
  return stdin !== 'data' || operands.length > 1 || args.some(a => /^-\w*(?:[frR]|e.)|^--(?:$|file|regexp|recursive)/.test(a));
};

export const isRead = (event: HookEvent): boolean => ['Read', 'Grep'].includes(event.tool_name || '')
  || (event.tool_name === 'Bash' && commandsIn(event.tool_input?.command || '', event.cwd || process.cwd()).some(readsFile));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const capFor = (type?: string): number => {
  const keys = type ? [type, type.slice(type.lastIndexOf(':') + 1)] : [];
  let env: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(process.env.BANK_TOOL_CAP_TABLE ?? '');
    if (isRecord(parsed)) env = parsed;
  } catch {}
  for (const table of [env, CAPS]) for (const k of keys) {
    const value = table[k];
    if (valid(value)) return value;
  }
  return DEFAULT_CAP;
};
