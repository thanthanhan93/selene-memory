// Ledger hook: reads dispatch and outcome hook events and records ledger rows.
import { existsSync } from 'node:fs';
import { BANK } from '../../infra/roots.mjs';
import { writeSpawningMarker } from '../../entity/role-map.mjs';
import { hasFlag, splitCommandSegments } from '../../infra/shell-parse.mjs';
import { usageError } from '../../infra/help.mjs';
import { readStdin } from '../../infra/stdin.mjs';
import { handleLeadPrompt, handleSubagentDispatch, handleSubagentStart, handleSubagentStop, handleSessionStop } from './ledger-subagent.mjs';
import { handleOrcaAgentLaunch, handleOrcaWorkerDone, handleOrcaWorkerStart, handlePrOpen, isOrcaCli, parseOrcaWorkerStartOutputs, startFailureFromText } from './ledger-orca.mjs';

const AGENT_TOOLS = new Set(['Agent', 'invoke_subagent']);
const SHELL_CLAUSE_PREFIXES = new Set(['do', 'then', 'else']);

/** @param {string} cmd */
function normalizeBashSegments(cmd) {
  const { segments, heredocs, assignments } = splitCommandSegments(cmd);
  const normalized = segments.map(seg => {
    let tokens = seg.tokens;
    while (tokens.length && SHELL_CLAUSE_PREFIXES.has(tokens[0])) tokens = tokens.slice(1);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    return { ...seg, tokens };
  });
  return { normalized, heredocs, assignments };
}

/**
 * @param {Record<string, unknown>} event
 * @param {{ cli?: string, bank?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
function processLedgerHook(event, { cli: cliArg, bank = BANK, env = process.env } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || !existsSync(bank)) return;
  const cli = /** @type {string} */ (cliArg || event.cli || '?');
  const cwd = /** @type {string} */ (event.cwd || process.cwd());
  const hook = event.hook_event_name;
  if (hook === 'UserPromptSubmit') return handleLeadPrompt(event, { bank, cwd, env, cli });
  if (hook === 'PreToolUse') {
    if (event.tool_name !== 'Bash') return;
    const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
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
        const err = /** @type {Error} */ (e);
        console.error(`bank: ledger-hook: writeSpawningMarker: ${err.message}`);
      }
    }
    return;
  }
  if (hook === 'PostToolUse') {
    const tool = /** @type {string} */ (event.tool_name);
    if (AGENT_TOOLS.has(tool)) return handleSubagentDispatch(event, { bank, cwd, env, cli });
    if (tool === 'Bash') {
      const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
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
    const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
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

/** @param {string[]} args @returns {{ ok: true, cli: string } | { ok: false, error: string }} */
function parseHookArgs(args) {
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

/** @param {string[]} [args] @param {{ bank?: string, env?: NodeJS.ProcessEnv, readInput?: () => string }} [opts] */
export function ledgerHookMain(args = [], { bank = BANK, env = process.env, readInput = readStdin } = {}) {
  const parsed = parseHookArgs(args);
  if (!parsed.ok) { console.error(usageError('ledger-hook', `bank: ledger-hook: ${/** @type {{ ok: false, error: string }} */ (parsed).error}`)); return 2; }
  try {
    const raw = readInput();
    if (!raw || !raw.trim()) return 0;
    const event = JSON.parse(raw);
    processLedgerHook(event, { cli: parsed.cli, bank, env });
  } catch {}
  return 0;
}
