import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'bin/bank.mjs');
const configPath = join(root, 'config/defaults.json');
let cachedCfg;
const adapterCfg = () => {
  if (cachedCfg !== undefined) return cachedCfg;
  try {
    const t = JSON.parse(readFileSync(configPath, 'utf8'))?.timeouts;
    if (typeof t?.adapter_ms?.default !== 'number') throw new Error('missing adapter_ms');
    const roleWaitMs = typeof t?.role_map_wait_ms?.default === 'number' ? t.role_map_wait_ms.default : 0;
    return (cachedCfg = { adapterMs: t.adapter_ms.default, roleWaitMs });
  } catch (e) { console.error('bank: config:', e.message); return (cachedCfg = null); }
};

const agyDir = (input = {}) => {
  if (process.env.BANK_AGY_DIR) return process.env.BANK_AGY_DIR;
  const id = typeof input.conversationId === 'string' && input.conversationId ? input.conversationId : '';
  if (id && typeof input.transcriptPath === 'string') {
    const i = input.transcriptPath.indexOf(`/brain/${id}/`);
    if (i > 0) return input.transcriptPath.slice(0, i);
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
};

const reportError = (cwd, prefix, detail) => {
  const msg = String(detail ?? '').replace(/\s+/g, ' ').trim();
  console.error(prefix, msg);
};

function findTranscript(input, { preferFull = false } = {}) {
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

const parse = s => { try { return JSON.parse(s); } catch { return {}; } };
const REPORT_FIELD_RE = /^\*{0,2}(?:VERDICT|COMMIT|TESTS)\*{0,2}:/mi;

function unwrapString(val) {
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

function readChildReport(input) {
  const file = findTranscript(input, { preferFull: true });
  if (!file) return '';
  let lastSendMessage = '';
  let lastContent = '';
  try {
    const raw = readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.includes('PLANNER_RESPONSE')) continue;
      const rec = parse(line);
      if (rec?.type !== 'PLANNER_RESPONSE') continue;
      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          if (tc?.name !== 'send_message') continue;
          const msg = unwrapString(tc.args?.Message ?? tc.args?.message);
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

function readChildPrompt(input) {
  const file = findTranscript(input, { preferFull: true });
  if (!file) return '';
  try {
    const raw = readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.includes('SYSTEM_MESSAGE')) continue;
      const rec = parse(line);
      if (rec?.type !== 'SYSTEM_MESSAGE' || typeof rec.content !== 'string') continue;
      if (!rec.content.includes('[Message]')) continue;
      const m = rec.content.match(/content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/);
      if (m && m[1].trim()) return m[1];
    }
  } catch {}
  return '';
}

function hasUserInput(input) {
  const file = findTranscript(input);
  if (!file) return false;
  try {
    const raw = readFileSync(file, 'utf8');
    if (!raw.includes('"USER_INPUT"')) return false;
    for (const line of raw.split('\n')) {
      if (!line.includes('USER_INPUT')) continue;
      try { if (JSON.parse(line)?.type === 'USER_INPUT') return true; } catch {}
    }
  } catch {}
  return false;
}

const isChild = input => input.lastUserInput === '' && !hasUserInput(input);

function readChildSummary(conversationId, input) {
  const dbPath = join(agyDir(input), 'conversation_summaries.db');
  if (!conversationId || !existsSync(dbPath)) return null;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT parent_conversation_id, agent_name FROM conversation_summaries WHERE conversation_id = ?').get(conversationId);
    if (!row) return null;
    return {
      parent: typeof row.parent_conversation_id === 'string' && row.parent_conversation_id ? row.parent_conversation_id : null,
      agent: typeof row.agent_name === 'string' && row.agent_name ? row.agent_name : null,
    };
  } catch { return null; } finally { try { db?.close(); } catch {} }
}

const GUARD_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PreInvocation']);

function childIdentity(input) {
  const { hookEventName, conversationId } = input;
  if (!GUARD_EVENTS.has(hookEventName ?? '')) return {};
  const info = readChildSummary(conversationId, input);
  if (!info?.parent) return {};
  return { agent_id: conversationId, ...(info.agent ? { agent_type: info.agent } : {}) };
}

const TOOLS = { run_command: 'Bash', read_file: 'Read', write_file: 'Write', edit_file: 'Edit', invoke_subagent: 'Agent' };
const snake = k => k.replace(/[A-Z]/g, (c, i) => (i ? '_' : '') + c.toLowerCase());
const RENAME = { command_line: 'command', path: 'file_path', replacement: 'new_string', target: 'old_string' };

function canonicalEvent(input) {
  const call = input.toolCall || {};
  const args = Object.fromEntries(Object.entries(call.args || {}).map(([k, v]) => [RENAME[snake(k)] ?? snake(k), v]));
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
    ...(call.name ? { tool_name: TOOLS[call.name] ?? call.name, tool_input: args } : {}),
    ...(input.hookEventName === 'PostToolUse' ? { tool_response: input.error ? { is_error: true, error: String(input.error) } : { is_error: false } } : {}),
  };
}

const denyOf = out => { const r = parse(out), h = r.hookSpecificOutput || {}; return h.permissionDecision === 'deny' || r.decision === 'block' ? (h.permissionDecisionReason || r.reason || 'bank guard denied') : null; };
const inject = texts => texts.length ? { injectSteps: texts.map(text => ({ systemMessage: { systemMessage: text } })) } : null;

// PreToolUse must print nothing to proceed: probed 2026-11-25 on agy cli-1.5.16, `{}` and `{"decision":""}` both deny the call.
const HANDLERS = {
  async SessionStart({ run, ev, input }) {
    if (isChild(input)) {
      const info = readChildSummary(input.conversationId, input);
      ev.hook_event_name = 'SubagentStart';
      ev.agent_id = input.conversationId;
      if (info?.agent) ev.agent_type = info.agent;
      const [ctx, guardOut] = await Promise.all([
        run('context', 'subagent', '--cli', 'agy'),
        run('guard', 'run', 'subagent-start', '--cli', 'agy'),
      ]);
      const guardText = parse(guardOut).hookSpecificOutput?.additionalContext;
      return inject([ctx, guardText].filter(Boolean));
    }
    const role = (process.env.ORCA_TERMINAL_HANDLE || process.env.ORCA_AGENT_SESSION_ID) ? parse(await run('context', 'role', '--session', input.conversationId)) : null;
    const worker = role?.mode === 'worker';
    const baseNames = worker ? ['rules', 'protocol'] : (Array.isArray(role?.context) ? role.context : ['glossary', 'glossary --inbox', 'protocol', 'rules']);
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
    if (input.invocationNum > 0) {
      if (isChild(input)) return null;
      ev.hook_event_name = 'PostToolUse';
      const reply = parse(await run('context-check'));
      return inject([reply.hookSpecificOutput?.additionalContext].filter(Boolean));
    }
    if (input.invocationNum !== 0) return null;
    const replies = (await Promise.all([
      isChild(input) ? '' : run('context-check'),
      isChild(input) ? '' : run('ledger-hook', '--cli', 'agy'),
      run('guard', 'run', 'prompt-submit', '--cli', 'agy'),
    ])).map(parse);
    const blocked = replies.find(r => r.decision === 'block');
    if (blocked) return { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: blocked.reason || 'bank guard denied' } }] };
    return inject(replies.map(r => r.hookSpecificOutput?.additionalContext).filter(Boolean));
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
    if (isChild(input)) {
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
    const r = parse(ctxOut);
    if (r.decision === 'block') return { decision: 'continue', reason: r.reason || '' };
    return null;
  },
};

async function main() {
  const raw = await new Promise(ok => { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x => s += x); process.stdin.on('end', () => ok(s)); });
  const input = parse(raw);
  if (process.env.BANK_DUMP_EVENTS) {
    try { mkdirSync(process.env.BANK_DUMP_EVENTS, { recursive: true }); writeFileSync(join(process.env.BANK_DUMP_EVENTS, `${Date.now()}-${process.pid}.json`), JSON.stringify(input, null, 2)); } catch (e) { reportError(input.cwd, 'bank: event dump:', e.message); }
  }
  const handler = HANDLERS[input.hookEventName], c0 = adapterCfg();
  if (!handler || c0 === null) return;
  const ev = canonicalEvent(input);
  const run = (...argv) => {
    const extraWait = process.env.ORCA_TERMINAL_HANDLE && process.env.ORCA_AGENT_LAUNCH && argv[0] === 'context' ? (Number(process.env.BANK_ROLE_MAP_WAIT_MS) || c0.roleWaitMs) : 0;
    const timeout = (Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || c0.adapterMs) + extraWait;
    return new Promise(ok => {
      const c = execFile(process.execPath, [script, ...argv], { cwd: input.cwd || process.cwd(), timeout }, (e, out) => { if (e) reportError(input.cwd, 'bank:', `${argv[0]}: ${e.message}`); ok(e ? '' : out.trim()); });
      c.stdin.on('error', () => {});
      c.stdin.end(JSON.stringify(ev));
    });
  };
  let reply = null;
  try {
    reply = await handler({ run, ev, input });
  } catch (e) {
    reportError(input.cwd, 'bank: adapter:', e instanceof Error ? e.message : e);
  }
  if (reply) process.stdout.write(JSON.stringify(reply));
}

await main();
