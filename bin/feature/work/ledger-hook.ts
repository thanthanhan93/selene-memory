// Ledger hook: reads dispatch and outcome hook events and records ledger rows.
import { existsSync } from 'node:fs';
import { bankDir } from '../../infra/roots.ts';
import { writeSpawningMarker } from '../../entity/role-map.ts';
import { hasFlag, splitCommandSegments } from '../../infra/shell-parse.ts';
import { usageError } from '../../infra/help.ts';
import { readStdin } from '../../infra/stdin.ts';
import { handleLeadPrompt, handleSubagentDispatch, handleSubagentStart, handleSubagentStop, handleSessionStop } from './ledger-subagent.ts';
import { handleOrcaAgentLaunch, handleOrcaWorkerDone, handleOrcaWorkerStart, handlePrOpen, isOrcaCli, parseOrcaWorkerStartOutputs, startFailureFromText } from './ledger-orca.ts';

const AGENT_TOOLS = new Set(['Agent', 'invoke_subagent']);
const SHELL_CLAUSE_PREFIXES = new Set(['do', 'then', 'else']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function bashCommand(event: Record<string, unknown>): string {
  const input = event.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const command = (input as { command?: unknown }).command;
  return typeof command === 'string' ? command : String(command ?? '');
}

function normalizeBashSegments(cmd: string) {
  const { segments, heredocs, assignments } = splitCommandSegments(cmd);
  const normalized = segments.map(seg => {
    let tokens = seg.tokens;
    while (tokens.length && SHELL_CLAUSE_PREFIXES.has(tokens[0])) tokens = tokens.slice(1);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    return { ...seg, tokens };
  });
  return { normalized, heredocs, assignments };
}

function processLedgerHook(event: unknown, { cli: cliArg, bank = bankDir(), env = process.env }: { cli?: string; bank?: string; env?: NodeJS.ProcessEnv } = {}) {
  if (!isRecord(event) || !existsSync(bank)) return;
  const cli = cliArg || (event.cli ? String(event.cli) : '') || '?';
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  const hook = event.hook_event_name;
  if (hook === 'UserPromptSubmit') return handleLeadPrompt(event, { bank, cwd, env, cli });
  if (hook === 'PreToolUse') {
    if (event.tool_name !== 'Bash') return;
    const cmd = bashCommand(event);
    const { normalized, assignments } = normalizeBashSegments(cmd);
    const isWorkerStart = normalized.some(seg => (
      isOrcaCli(seg, assignments)
      && seg.tokens[1] === 'orchestration'
      && seg.tokens[2] === 'worker-start'
      && !hasFlag(seg.tokens, '--help')
      && !hasFlag(seg.tokens, '--dry-run')
    ));
    if (isWorkerStart) {
      try { writeSpawningMarker({ bank }); } catch (e) {
        console.error(`bank: ledger-hook: writeSpawningMarker: ${(e as Error).message}`);
      }
    }
    return;
  }
  if (hook === 'PostToolUse') {
    const tool = typeof event.tool_name === 'string' ? event.tool_name : '';
    if (AGENT_TOOLS.has(tool)) return handleSubagentDispatch(event, { bank, cwd, env, cli });
    if (tool === 'Bash') {
      const cmd = bashCommand(event);
      const { normalized, heredocs, assignments } = normalizeBashSegments(cmd);
      const workerStartCount = normalized.filter(s => isOrcaCli(s, assignments) && s.tokens[1] === 'orchestration' && s.tokens[2] === 'worker-start').length;
      const startOutputs = workerStartCount > 0 ? parseOrcaWorkerStartOutputs(event.tool_response) : [];
      let workerStartIdx = 0;
      for (let i = 0; i < normalized.length; i++) {
        const seg = normalized[i];
        const { tokens } = seg;
        if (isOrcaCli(seg, assignments) && tokens[1] === 'orchestration' && tokens[2] === 'worker-start') {
          const dispatches = workerStartCount === 1
            ? startOutputs
            : (startOutputs[workerStartIdx] ? [startOutputs[workerStartIdx]] : []);
          workerStartIdx++;
          handleOrcaWorkerStart(seg, i > 0 ? normalized[i - 1] : null, heredocs, event, { bank, cwd, env, cli }, dispatches, assignments);
        } else if (isOrcaCli(seg, assignments) && tokens[1] === 'agent' && tokens[2] === 'launch') {
          handleOrcaAgentLaunch(tokens, event, { bank, cwd, env, cli }, assignments);
        } else if (isOrcaCli(seg, assignments) && tokens[1] === 'orchestration' && tokens[2] === 'send' && hasFlag(tokens, '--type')) {
          handleOrcaWorkerDone(tokens, event, { bank, cwd, env, cli });
        } else if ((tokens[0] === 'gh' || tokens[0] === 'gh-axi') && tokens[1] === 'pr' && tokens[2] === 'create') {
          handlePrOpen(tokens, event, { bank, cwd, env, cli });
        }
      }
      return;
    }
    return;
  }
  if (hook === 'PostToolUseFailure') {
    if (event.tool_name !== 'Bash') return;
    const cmd = bashCommand(event);
    const { normalized, heredocs, assignments } = normalizeBashSegments(cmd);
    const starts = normalized.filter(s => isOrcaCli(s, assignments) && s.tokens[1] === 'orchestration' && s.tokens[2] === 'worker-start');
    if (starts.length !== 1) return;
    const resp = event.error ?? event.tool_response;
    const fromText = startFailureFromText(resp);
    const entries = parseOrcaWorkerStartOutputs(resp).map(e => ({ ...fromText, ...e }));
    const i = normalized.indexOf(starts[0]);
    handleOrcaWorkerStart(starts[0], i > 0 ? normalized[i - 1] : null, heredocs, event, { bank, cwd, env, cli }, entries, assignments, true);
    return;
  }
  if (hook === 'SubagentStart') return handleSubagentStart(event, { bank, cwd, env, cli });
  if (hook === 'Stop' || hook === 'SubagentStop') {
    if (event.agent_id) return handleSubagentStop(event, { bank, cwd, env, cli });
    return handleSessionStop(event, { bank, cwd, env, cli });
  }
}

function parseHookArgs(args: string[]): { ok: true; cli: string } | { ok: false; error: string } {
  let cli = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--cli') {
      const v = args[i + 1];
      if (v === undefined || !v || v.startsWith('--')) return { ok: false, error: '--cli needs a value' };
      cli = v;
      i++;
    } else if (a.startsWith('--cli=')) {
      const v = a.slice(6);
      if (!v) return { ok: false, error: '--cli needs a value' };
      cli = v;
    } else {
      return { ok: false, error: `unknown argument ${a}` };
    }
  }
  return { ok: true, cli };
}

export function ledgerHookMain(args: string[] = [], { bank = bankDir(), env = process.env, readInput = readStdin }: { bank?: string; env?: NodeJS.ProcessEnv; readInput?: () => string } = {}) {
  const parsed = parseHookArgs(args);
  if (parsed.ok === false) { console.error(usageError('ledger-hook', `bank: ledger-hook: ${parsed.error}`)); return 2; }
  try {
    const raw = readInput();
    if (!raw || !raw.trim()) return 0;
    const event: unknown = JSON.parse(raw);
    processLedgerHook(event, { cli: parsed.cli, bank, env });
  } catch {}
  return 0;
}
