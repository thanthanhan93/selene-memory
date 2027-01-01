import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'bin/bank.ts');
const configPath = join(root, 'config/defaults.json');
// Protocol with bin/feature/group/learn-model.ts askAgy: set only in Learning's agy child environment.
const LEARN_AGY_SIGNAL_ENV = 'SELENE_LEARN_AGY';
type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const asRecord = (v: unknown): JsonObject => (isRecord(v) ? v : {});
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface AgyInput {
  conversationId?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
  lastUserInput?: unknown;
  hookEventName?: unknown;
  cwd?: unknown;
  error?: unknown;
  invocationNum?: unknown;
  continuationActive?: unknown;
  toolCall?: unknown;
}

interface AgyCfg {
  adapterMs: number;
  roleWaitMs: number;
}

let cachedCfg: AgyCfg | null | undefined;
const adapterCfg = (): AgyCfg | null => {
  if (cachedCfg !== undefined) return cachedCfg;
  try {
    const file = asRecord(JSON.parse(readFileSync(configPath, 'utf8')));
    const t = asRecord(file.timeouts);
    const adapter = asRecord(t.adapter_ms);
    if (typeof adapter.default !== 'number') throw new Error('missing adapter_ms');
    const roleWait = asRecord(t.role_map_wait_ms);
    const roleWaitMs = typeof roleWait.default === 'number' ? roleWait.default : 0;
    return (cachedCfg = { adapterMs: adapter.default, roleWaitMs });
  } catch (e) { console.error('bank: config:', errorMessage(e)); return (cachedCfg = null); }
};

const agyDir = (input: AgyInput = {}): string => {
  if (process.env.BANK_AGY_DIR) return process.env.BANK_AGY_DIR;
  const id = typeof input.conversationId === 'string' && input.conversationId ? input.conversationId : '';
  if (id && typeof input.transcriptPath === 'string') {
    const i = input.transcriptPath.indexOf(`/brain/${id}/`);
    if (i > 0) return input.transcriptPath.slice(0, i);
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
};

const reportError = (prefix: string, detail: unknown) => {
  const msg = String(detail ?? '').replace(/\s+/g, ' ').trim();
  console.error(prefix, msg);
};

function findTranscript(input: AgyInput, { preferFull = false }: { preferFull?: boolean } = {}): string {
  if (typeof input.transcriptPath === 'string' && input.transcriptPath) {
    if (preferFull && basename(input.transcriptPath) === 'transcript.jsonl') {
      const full = join(dirname(input.transcriptPath), 'transcript_full.jsonl');
      if (existsSync(full)) return full;
    }
    if (existsSync(input.transcriptPath)) return input.transcriptPath;
  }
  const dirs = [];
  if (typeof input.artifactDirectoryPath === 'string' && input.artifactDirectoryPath) dirs.push(input.artifactDirectoryPath);
  if (typeof input.conversationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(input.conversationId)) {
    dirs.push(join(agyDir(input), 'brain', input.conversationId));
  }
  const names = preferFull ? ['transcript_full.jsonl', 'transcript.jsonl'] : ['transcript.jsonl', 'transcript_full.jsonl'];
  for (const d of dirs) {
    for (const name of names) {
      const p = join(d, '.system_generated', 'logs', name);
      if (existsSync(p)) return p;
    }
  }
  return '';
}

const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return {}; } };
const REPORT_FIELD_RE = /^\*{0,2}(?:VERDICT|COMMIT|TESTS)\*{0,2}:/mi;

function unwrapString(val: unknown): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"')) {
    if (trimmed.endsWith('"')) {
      const parsed = parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    }
    if (!trimmed.includes('\n')) return trimmed.slice(1).replace(/\\r\\n|\\n/g, '\n').replace(/\\"/g, '"').trim();
  }
  return trimmed;
}

function readChildReport(input: AgyInput): string {
  const file = findTranscript(input, { preferFull: true });
  if (!file) return '';
  let lastSendMessage = '';
  let lastContent = '';
  try {
    const raw = readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.includes('PLANNER_RESPONSE')) continue;
      const rec = parse(line);
      if (!isRecord(rec) || rec.type !== 'PLANNER_RESPONSE') continue;
      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          if (!isRecord(tc) || tc.name !== 'send_message') continue;
          const tcArgs = asRecord(tc.args);
          const msg = unwrapString(tcArgs.Message ?? tcArgs.message);
          if (msg) lastSendMessage = msg;
        }
      }
      if (typeof rec.content === 'string' && rec.content.trim()) lastContent = rec.content.trim();
    }
  } catch {}
  if (REPORT_FIELD_RE.test(lastSendMessage)) return lastSendMessage;
  if (REPORT_FIELD_RE.test(lastContent)) return lastContent;
  return lastSendMessage || lastContent;
}

function readChildPrompt(input: AgyInput): string {
  const file = findTranscript(input, { preferFull: true });
  if (!file) return '';
  try {
    const raw = readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.includes('SYSTEM_MESSAGE')) continue;
      const rec = parse(line);
      if (!isRecord(rec) || rec.type !== 'SYSTEM_MESSAGE' || typeof rec.content !== 'string') continue;
      if (!rec.content.includes('[Message]')) continue;
      const m = rec.content.match(/content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/);
      if (m && m[1].trim()) return m[1];
    }
  } catch {}
  return '';
}

function hasUserInput(input: AgyInput): boolean {
  const file = findTranscript(input);
  if (!file) return false;
  try {
    const raw = readFileSync(file, 'utf8');
    if (!raw.includes('"USER_INPUT"')) return false;
    for (const line of raw.split('\n')) {
      if (!line.includes('USER_INPUT')) continue;
      try { const rec = parse(line); if (isRecord(rec) && rec.type === 'USER_INPUT') return true; } catch {}
    }
  } catch {}
  return false;
}

const isChild = (input: AgyInput): boolean => input.lastUserInput === '' && !hasUserInput(input);

function readChildSummary(conversationId: unknown, input: AgyInput): { parent: string | null; agent: string | null } | null {
  const dbPath = join(agyDir(input), 'conversation_summaries.db');
  if (typeof conversationId !== 'string' || !conversationId || !existsSync(dbPath)) return null;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT parent_conversation_id, agent_name FROM conversation_summaries WHERE conversation_id = ?').get(conversationId);
    if (!isRecord(row)) return null;
    return {
      parent: typeof row.parent_conversation_id === 'string' && row.parent_conversation_id ? row.parent_conversation_id : null,
      agent: typeof row.agent_name === 'string' && row.agent_name ? row.agent_name : null,
    };
  } catch { return null; } finally { try { db?.close(); } catch {} }
}

type Run = (...argv: string[]) => Promise<string>;

async function isDispatchedWorker(input: AgyInput, run: Run): Promise<boolean> {
  if (!process.env.ORCA_TERMINAL_HANDLE && !process.env.ORCA_AGENT_SESSION_ID) return false;
  const role = asRecord(parse(await run('context', 'role', '--session', String(input.conversationId ?? ''))));
  return role.mode === 'worker';
}

const isSubagent = async (input: AgyInput, run: Run): Promise<boolean> => {
  const summary = typeof input.conversationId === 'string' && input.conversationId ? readChildSummary(input.conversationId, input) : null;
  if (summary) return Boolean(summary.parent);
  if (!isChild(input)) return false;
  return !(await isDispatchedWorker(input, run));
};

const GUARD_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PreInvocation']);

function childIdentity(input: AgyInput): { agent_id?: unknown; agent_type?: string } {
  const { hookEventName, conversationId } = input;
  if (typeof hookEventName !== 'string' || !GUARD_EVENTS.has(hookEventName)) return {};
  const info = readChildSummary(conversationId, input);
  if (!info?.parent) return {};
  return { agent_id: conversationId, ...(info.agent ? { agent_type: info.agent } : {}) };
}

const TOOLS: Record<string, string> = { run_command: 'Bash', read_file: 'Read', write_file: 'Write', edit_file: 'Edit', invoke_subagent: 'Agent' };
const snake = (k: string): string => k.replace(/[A-Z]/g, (c, i) => (i ? '_' : '') + c.toLowerCase());
const RENAME: Record<string, string> = { command_line: 'command', path: 'file_path', replacement: 'new_string', target: 'old_string' };
const toolName = (name: unknown): unknown => (typeof name === 'string' && Object.hasOwn(TOOLS, name) ? TOOLS[name] : name);

interface CanonicalEvent {
  cli: string;
  hook_event_name?: unknown;
  session_id?: unknown;
  agent_id?: unknown;
  agent_type?: string;
  cwd?: unknown;
  transcript_path?: string;
  artifact_dir?: unknown;
  prompt?: unknown;
  stop_hook_active?: boolean;
  tool_name?: unknown;
  tool_input?: JsonObject;
  tool_response?: { is_error: boolean; error?: string };
  error?: string;
  last_assistant_message?: string;
}

function canonicalEvent(input: AgyInput): CanonicalEvent {
  const call = asRecord(input.toolCall);
  const args = Object.fromEntries(Object.entries(asRecord(call.args)).map(([k, v]) => [RENAME[snake(k)] ?? snake(k), v]));
  const transcriptPath = typeof input.transcriptPath === 'string' && input.transcriptPath
    ? input.transcriptPath
    : (input.conversationId || input.artifactDirectoryPath ? findTranscript(input) : '');
  return {
    cli: 'agy',
    hook_event_name: input.hookEventName === 'PreInvocation' ? 'UserPromptSubmit' : input.hookEventName,
    session_id: input.conversationId,
    ...childIdentity(input),
    cwd: input.cwd,
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    ...(input.artifactDirectoryPath ? { artifact_dir: input.artifactDirectoryPath } : {}),
    ...(input.hookEventName === 'PreInvocation' ? { prompt: input.lastUserInput } : {}),
    ...(input.hookEventName === 'Stop' ? { stop_hook_active: Boolean(input.continuationActive) } : {}),
    ...(call.name ? { tool_name: toolName(call.name), tool_input: args } : {}),
    ...(input.hookEventName === 'PostToolUse' ? { tool_response: input.error ? { is_error: true, error: String(input.error) } : { is_error: false } } : {}),
  };
}

const hookOutputOf = (out: unknown): JsonObject => asRecord(asRecord(out).hookSpecificOutput);
const additionalContextOf = (out: unknown): unknown => hookOutputOf(out).additionalContext;
const denyOf = (out: string): unknown => {
  const parsed = parse(out), r = asRecord(parsed), h = hookOutputOf(parsed);
  return h.permissionDecision === 'deny' || r.decision === 'block' ? (h.permissionDecisionReason || r.reason || 'bank guard denied') : null;
};
const inject = (texts: unknown[]) => texts.length ? { injectSteps: texts.map(text => ({ systemMessage: { systemMessage: text } })) } : null;

interface HandlerCtx {
  run: Run;
  ev: CanonicalEvent;
  input: AgyInput;
}

// PreToolUse must print nothing to proceed: probed 2026-11-25 on agy cli-1.5.16, `{}` and `{"decision":""}` both deny the call.
const HANDLERS: Record<string, (ctx: HandlerCtx) => Promise<unknown>> = {
  async SessionStart({ run, ev, input }) {
    if (process.env[LEARN_AGY_SIGNAL_ENV] === '1') return null;
    if (await isSubagent(input, run)) {
      const info = readChildSummary(input.conversationId, input);
      ev.hook_event_name = 'SubagentStart';
      ev.agent_id = input.conversationId;
      if (info?.agent) ev.agent_type = info.agent;
      const [ctx, guardOut] = await Promise.all([
        run('context', 'subagent', '--cli', 'agy'),
        run('guard', 'run', 'subagent-start', '--cli', 'agy'),
      ]);
      const guardText = additionalContextOf(parse(guardOut));
      return inject([ctx, guardText].filter(Boolean));
    }
    const role = (process.env.ORCA_TERMINAL_HANDLE || process.env.ORCA_AGENT_SESSION_ID) ? asRecord(parse(await run('context', 'role', '--session', String(input.conversationId ?? '')))) : null;
    const worker = role?.mode === 'worker';
    const roleContext = role?.context;
    const validRoleContext = Array.isArray(roleContext) && roleContext.every((name): name is string => typeof name === 'string') ? roleContext : null;
    const baseNames: string[] = worker ? ['rules', 'protocol'] : (validRoleContext ?? ['glossary', 'glossary --inbox', 'protocol', 'rules']);
    const ctxNames = baseNames.includes('glossary') && !baseNames.includes('glossary --inbox')
      ? baseNames.flatMap(name => name === 'glossary' ? [name, 'glossary --inbox'] : [name])
      : baseNames;
    const parts = await Promise.all([
      ...ctxNames.map(name => run('context', ...name.split(' '))),
      run('backlog', 'sync', '--bg'),
    ]);
    return inject(parts.slice(0, ctxNames.length).filter(Boolean));
  },
  async PreToolUse({ run, ev }) {
    const outs = await Promise.all([
      ev.tool_name === 'Bash' ? run('git-guard') : '',
      run('guard', 'run', 'before-tool', '--cli', 'agy'),
      ev.tool_name === 'Bash' ? run('ledger-hook', '--cli', 'agy') : '',
    ]);
    const reason = outs.map(denyOf).find(Boolean);
    return reason ? { decision: 'deny', reason } : null;
  },
  async PreInvocation({ run, ev, input }) {
    if (typeof input.invocationNum === 'number' && input.invocationNum > 0) {
      if (await isSubagent(input, run)) return null;
      ev.hook_event_name = 'PostToolUse';
      const reply = parse(await run('context-check'));
      return inject([additionalContextOf(reply)].filter(Boolean));
    }
    if (input.invocationNum !== 0) return null;
    const subagent = await isSubagent(input, run);
    const replies = (await Promise.all([
      subagent ? '' : run('context-check'),
      subagent ? '' : run('ledger-hook', '--cli', 'agy'),
      run('guard', 'run', 'prompt-submit', '--cli', 'agy'),
    ])).map(parse).map(asRecord);
    const blocked = replies.find(r => r.decision === 'block');
    if (blocked) return { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: blocked.reason || 'bank guard denied' } }] };
    return inject(replies.map(additionalContextOf).filter(Boolean));
  },
  // after-tool guards still run (signals); agy has no channel to inject their context.
  async PostToolUse({ run, ev, input }) {
    if (input.error) { ev.hook_event_name = 'PostToolUseFailure'; ev.error = String(input.error); }
    await Promise.all([
      ...(!input.error ? [
        run('guard', 'run', 'after-tool', '--cli', 'agy'),
        ev.tool_name === 'Agent' || ev.tool_name === 'Bash' ? run('ledger-hook', '--cli', 'agy') : '',
      ] : [
        ev.tool_name === 'Bash' ? run('ledger-hook', '--cli', 'agy') : '',
      ]),
    ]);
    return {};
  },
  async Stop({ run, ev, input }) {
    if (await isSubagent(input, run)) {
      const info = readChildSummary(input.conversationId, input);
      ev.hook_event_name = 'SubagentStop';
      ev.agent_id = input.conversationId;
      if (info?.parent) ev.session_id = info.parent;
      if (info?.agent) ev.agent_type = info.agent;
      const report = readChildReport(input);
      if (report) ev.last_assistant_message = report;
      const prompt = readChildPrompt(input);
      if (prompt) ev.prompt = prompt;
      await run('ledger-hook', '--cli', 'agy');
      return null;
    }
    const report = readChildReport(input);
    if (report) ev.last_assistant_message = report;
    const [ctxOut] = await Promise.all([run('context-check'), run('ledger-hook', '--cli', 'agy')]);
    await run('sync', '--bg');
    const r = asRecord(parse(ctxOut));
    if (r.decision === 'block') return { decision: 'continue', reason: r.reason || '' };
    return null;
  },
};

async function main() {
  const raw = await new Promise<string>(ok => { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (x: string) => s += x); process.stdin.on('end', () => ok(s)); });
  const parsedInput = parse(raw);
  const input: AgyInput = isRecord(parsedInput) ? parsedInput : {};
  if (process.env.BANK_DUMP_EVENTS) {
    try { mkdirSync(process.env.BANK_DUMP_EVENTS, { recursive: true }); writeFileSync(join(process.env.BANK_DUMP_EVENTS, `${Date.now()}-${process.pid}.json`), JSON.stringify(input, null, 2)); } catch (e) { reportError('bank: event dump:', errorMessage(e)); }
  }
  const handler = typeof input.hookEventName === 'string' ? HANDLERS[input.hookEventName] : undefined, c0 = adapterCfg();
  if (!handler || c0 === null) return;
  const ev = canonicalEvent(input);
  const run: Run = (...argv) => {
    const extraWait = process.env.ORCA_TERMINAL_HANDLE && process.env.ORCA_AGENT_LAUNCH && argv[0] === 'context' ? (Number(process.env.BANK_ROLE_MAP_WAIT_MS) || c0.roleWaitMs) : 0;
    const timeout = (Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || c0.adapterMs) + extraWait;
    return new Promise<string>(ok => {
      const c = execFile(process.execPath, [script, ...argv], { cwd: String(input.cwd || process.cwd()), timeout }, (e, out) => { if (e) reportError('bank:', `${argv[0]}: ${e.message}`); ok(e ? '' : out.trim()); });
      c.stdin?.on('error', () => {});
      c.stdin?.end(JSON.stringify(ev));
    });
  };
  let reply: unknown = null;
  try {
    reply = await handler({ run, ev, input });
  } catch (e) {
    reportError('bank: adapter:', errorMessage(e));
  }
  if (reply) process.stdout.write(JSON.stringify(reply));
}

await main();
