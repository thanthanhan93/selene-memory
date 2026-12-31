// opencode loads only .js/.ts plugin files.
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detachBg } from '../../bin/infra/detach.ts';

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const asRecord = (v: unknown): JsonObject => (isRecord(v) ? v : {});
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

let getBank: () => string = () => '';
try { ({ bankDir: getBank } = await import('../../bin/infra/roots.ts')); } catch {}

const REAL_URL = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
const SCRIPT = fileURLToPath(new URL('../../bin/bank.ts', REAL_URL));
const CONFIG_PATH = fileURLToPath(new URL('../../config/defaults.json', REAL_URL));

interface AdapterCfg {
  adapterMs: number;
  roleWaitMs: number;
  leadTokens: number | undefined;
}

let cachedCfg: AdapterCfg | null | undefined;
const adapterCfg = (): AdapterCfg | null => {
  if (cachedCfg !== undefined) return cachedCfg;
  try {
    const file = asRecord(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')));
    const t = asRecord(file.timeouts);
    const adapter = asRecord(t.adapter_ms);
    if (typeof adapter.default !== 'number') throw new Error('missing adapter_ms');
    const roleWait = asRecord(t.role_map_wait_ms);
    const roleWaitMs = typeof roleWait.default === 'number' ? roleWait.default : 0;
    const ctxCfg = asRecord(file.context);
    const ocLeadTokens = asRecord(ctxCfg.lead_handoff_tokens_opencode).default;
    const fallbackLeadTokens = asRecord(ctxCfg.lead_handoff_tokens).default;
    const leadTokens = typeof ocLeadTokens === 'number' ? ocLeadTokens : (typeof fallbackLeadTokens === 'number' ? fallbackLeadTokens : undefined);
    return (cachedCfg = { adapterMs: adapter.default, roleWaitMs, leadTokens });
  } catch (e) {
    console.error('bank: config:', errorMessage(e));
    return (cachedCfg = null);
  }
};
const adapterMs = (): number | null => adapterCfg()?.adapterMs ?? null;
const positiveInt = (v: string | undefined): number | undefined => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};
const leadTokenLimit = (): number | undefined =>
  positiveInt(process.env.BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE)
  ?? positiveInt(process.env.BANK_CTX_LEAD_HANDOFF_TOKENS)
  ?? adapterCfg()?.leadTokens;

const dispatched = () => process.env.BANK_DISPATCH === '1';
const isServer = () => process.argv.includes('serve');
const serverEnv = (handle?: string, structured = false): NodeJS.ProcessEnv | undefined => {
  if (!isServer()) return undefined;
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  delete env.ORCA_AGENT_SESSION_ID;
  if (handle) env.ORCA_TERMINAL_HANDLE = handle;
  if (!handle && structured && process.env.ORCA_AGENT_SESSION_ID) env.ORCA_AGENT_SESSION_ID = process.env.ORCA_AGENT_SESSION_ID;
  return env;
};

const reportError = (prefix: string, detail: unknown, { event, sid }: { event?: string; sid?: string } = {}) => {
  const msg = String(detail ?? '').replace(/\s+/g, ' ').trim();
  const tags = [event ? `[event=${event}]` : '', sid ? `[session=${sid}]` : ''].filter(Boolean).join(' ');
  console.error(prefix, (tags ? `${msg} ${tags}` : msg).trim());
};

const bankEnv = (env: NodeJS.ProcessEnv | undefined, cwd: string | undefined, input: unknown, ...a: string[]): Promise<string | undefined> => {
  const c0 = adapterCfg();
  if (c0 === null) return Promise.resolve(undefined);
  const needsRoleWait = a[0] === 'context'
    && (env ? env.ORCA_TERMINAL_HANDLE : process.env.ORCA_TERMINAL_HANDLE)
    && process.env.ORCA_AGENT_LAUNCH;
  const extraWait = needsRoleWait ? (Number(process.env.BANK_ROLE_MAP_WAIT_MS) || c0.roleWaitMs) : 0;
  const timeout = (Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || c0.adapterMs) + extraWait;
  return new Promise<string | undefined>(ok => {
    const rec = asRecord(input);
    const c = execFile('node', [SCRIPT, ...a], { cwd, encoding: 'utf8', timeout, ...(env ? { env } : {}) }, (e, out) => {
      if (e) reportError('bank:', e.message, { event: typeof rec.hook_event_name === 'string' ? rec.hook_event_name : a[0], sid: typeof rec.session_id === 'string' ? rec.session_id : undefined });
      ok(e ? undefined : out.trim());
    });
    c.stdin?.on('error', () => {});
    c.stdin?.end(JSON.stringify(input));
  });
};
const bank = (cwd: string | undefined, input: unknown, ...a: string[]) => bankEnv(serverEnv(''), cwd, input, ...a);

const dumpTo = process.env.BANK_DUMP_EVENTS;
const dump = (kind: string, data: unknown) => {
  if (!dumpTo) return;
  try {
    mkdirSync(dumpTo, { recursive: true });
    writeFileSync(join(dumpTo, `${String(readdirSync(dumpTo).length + 1).padStart(3, '0')}-${kind}.json`), JSON.stringify({ kind, data }, null, 2));
  } catch (e) { console.error('bank: dump:', errorMessage(e)); }
};

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;
const readSessionHandle = (sid: unknown, bankDir: string = getBank()): string => {
  if (typeof sid !== 'string' || !SID_RE.test(sid) || !bankDir) return '';
  const file = join(bankDir, '.cache', 'opencode-session-handles', `${sid}.json`);
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') reportError('bank: session-handle:', err?.message, { event: 'session-handle', sid });
    return '';
  }
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) && typeof v.handle === 'string' && HANDLE_RE.test(v.handle) ? v.handle : '';
  } catch (e) {
    reportError('bank: session-handle:', errorMessage(e), { event: 'session-handle', sid });
    return '';
  }
};
const sessionHandle = (sid: unknown): string | undefined => (isServer() ? readSessionHandle(sid) : process.env.ORCA_TERMINAL_HANDLE);

const canonTool = (name: unknown): string => {
  const s = String(name);
  return /^(shell|bash)$/i.test(s) ? 'Bash' : /^subagent$/i.test(s) ? 'Agent' : s.replace(/^./, c => c.toUpperCase());
};
const canonInput = (input: unknown): JsonObject => Object.fromEntries(Object.entries(asRecord(input)).map(([k, v]) => [k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), v]));
const resourceOf = (tool: string, input: JsonObject): unknown => tool === 'Bash' ? input.command : (input.filePath ?? input.path ?? input.file_path);
interface Verdict { kind: 'none' | 'block'; text?: string; context?: string; systemMessage?: string }
const verdictOf = (out: unknown): Verdict => {
  let parsed: unknown;
  try { parsed = typeof out === 'string' ? JSON.parse(out) : undefined; } catch { return { kind: 'none' }; }
  const r = asRecord(parsed), h = asRecord(r.hookSpecificOutput);
  const sys = typeof r.systemMessage === 'string' && r.systemMessage ? r.systemMessage : undefined;
  const d = (typeof h.permissionDecision === 'string' ? h.permissionDecision : undefined) ?? (r.decision === 'block' ? 'deny' : undefined);
  const rawText = h.permissionDecisionReason ?? r.reason ?? 'guard: blocked (no reason given)';
  const text = typeof rawText === 'string' ? rawText : String(rawText);
  const context = typeof h.additionalContext === 'string' && h.additionalContext ? h.additionalContext : undefined;
  return { kind: d === 'deny' ? 'block' : 'none', text, ...(context ? { context } : {}), ...(sys ? { systemMessage: sys } : {}) };
};
// Failed call marker: opencode shell result.metadata.exit is 0 on success and 1 on failure (probed 2026-11-07 on the shell tool).
const isErrorResult = (e: unknown): boolean => {
  const meta = asRecord(asRecord(asRecord(e).result).metadata);
  return typeof meta.exit === 'number' && Number.isFinite(meta.exit) && meta.exit !== 0;
};

interface DetachOpts { cwd?: string; env?: NodeJS.ProcessEnv }
const detach = (prefix: string, args: string[], opts: DetachOpts, input?: unknown) => {
  detachBg('node', args, { ...opts, ...(input !== undefined ? { input: JSON.stringify(input) } : {}), onError: e => reportError(prefix, e.message, { event: args[1] }) });
};

interface PluginCtx {
  location?: { directory?: string };
  session: {
    hook: (name: string, fn: (e: JsonObject) => unknown) => unknown;
    get: (opts: { sessionID: string }) => Promise<unknown>;
    context?: (opts: { sessionID: string }) => Promise<unknown>;
  };
  tool: { hook: (name: string, fn: (e: JsonObject) => unknown) => unknown };
  permission: { hook: (name: string, fn: (e: JsonObject) => unknown) => unknown };
  event: { subscribe: (opts?: { signal?: AbortSignal }) => AsyncIterable<unknown> };
}

interface SessionState {
  dir: string;
  child: boolean;
  topLevel?: boolean;
  subagent?: boolean;
  agent?: unknown;
  context?: unknown;
  handle?: string;
}

interface StoredVerdict extends Verdict {
  tool: string;
  resource: unknown;
}

interface World {
  ctx: PluginCtx;
  sessions: Map<string, SessionState>;
  pendingSessions: Map<string, Promise<SessionState>>;
  sys: Map<string, string>;
  guards: Map<string, string>;
  lastTokens: Map<string, number>;
  warned: Set<string>;
  verdicts: Map<string, StoredVerdict>;
  subStarted: Set<string>;
  tell: (text: string) => void;
  bank: (sid: string, cwd: string, input: unknown, ...a: string[]) => Promise<string | undefined>;
  session: (sid: string) => Promise<SessionState>;
  who: (sid: string, s: SessionState) => JsonObject;
  ownsStructured: (sid: string) => boolean;
  end: () => void;
}

function newWorld(ctx: PluginCtx): World {
  const sessions = new Map<string, SessionState>();
  const pendingSessions = new Map<string, Promise<SessionState>>();
  const sys = new Map<string, string>();
  const guards = new Map<string, string>();
  const lastTokens = new Map<string, number>();
  const warned = new Set<string>();
  const verdicts = new Map<string, StoredVerdict>();
  const subStarted = new Set<string>();
  let structuredSession: string | undefined;
  const ownsStructured = (sid: string): boolean => {
    if (!process.env.ORCA_AGENT_SESSION_ID) return false;
    if (!isServer()) return true;
    if (!structuredSession) structuredSession = sid;
    return structuredSession === sid;
  };
  const bankFor = (sid: string, cwd: string, input: unknown, ...a: string[]) => bankEnv(serverEnv(sessionHandle(sid), ownsStructured(sid)), cwd, input, ...a);
  const resolveRole = async (cwd: string, sid: string): Promise<JsonObject | null> => {
    const handle = sessionHandle(sid);
    if (!handle && !ownsStructured(sid)) return null;
    try {
      const out = await bankFor(sid, cwd, undefined, 'context', 'role', '--session', sid);
      if (!out) return null;
      const parsed: unknown = JSON.parse(out);
      return isRecord(parsed) ? parsed : null;
    } catch { return null; }
  };
  const session = (sid: string): Promise<SessionState> => {
    const cached = sessions.get(sid);
    if (cached) {
      if (isServer() && !cached.subagent && readSessionHandle(sid) !== (cached.handle || '')) {
        sessions.delete(sid);
        sys.delete(sid);
      } else {
        return Promise.resolve(cached);
      }
    }
    const pending = pendingSessions.get(sid);
    if (pending) return pending;
    const p = (async (): Promise<SessionState> => {
      try {
        const resRaw = await ctx.session.get({ sessionID: sid });
        const res = asRecord(resRaw);
        const locDir = asRecord(res.location).directory;
        const d = typeof locDir === 'string' ? locDir : '';
        dump('session.get', resRaw);
        if (d) {
          const handle = isServer() ? readSessionHandle(sid) : '';
          let s: SessionState;
          if (res.parentID) {
            s = { dir: d, child: true, topLevel: false, subagent: true, agent: res.agent };
          } else if (handle || (!isServer() && sessionHandle(sid)) || ownsStructured(sid)) {
            const r = await resolveRole(d, sid);
            const worker = r?.mode === 'worker' ? true : (r?.hit ? false : (!sessionHandle(sid) && dispatched()));
            s = { dir: d, child: worker, topLevel: worker, subagent: false, agent: worker ? (r?.role || res.agent) : res.agent, context: Array.isArray(r?.context) ? r.context : null, ...(isServer() ? { handle } : {}) };
          } else {
            s = { dir: d, child: dispatched(), topLevel: dispatched(), subagent: false, agent: res.agent, ...(isServer() ? { handle: '' } : {}) };
          }
          sessions.set(sid, s);
          return s;
        }
      } catch (e) { reportError('bank: session dir:', errorMessage(e), { event: 'session.get', sid }); }
      return { dir: ctx.location?.directory || process.cwd(), child: false };
    })();
    pendingSessions.set(sid, p);
    return p.finally(() => pendingSessions.delete(sid));
  };
  const who = (sid: string, s: SessionState): JsonObject => s.child ? { agent_id: sid, ...(s.agent ? { agent_type: s.agent } : {}), ...(s.topLevel ? { top_level_worker: true } : {}) } : {};
  const end = () => {
    if (adapterMs() === null) return;
    try {
      const env = serverEnv('');
      detachBg('node', [SCRIPT, 'sync', '--bg'], { ...(env ? { env } : {}), onError: err => reportError('bank: sync:', err.message, { event: 'location.shutdown' }) });
    } catch (err) { reportError('bank: sync:', errorMessage(err), { event: 'location.shutdown' }); }
  };
  return { ctx, sessions, pendingSessions, sys, guards, lastTokens, warned, verdicts, subStarted, tell: text => console.error('bank: guard:', text), bank: bankFor, session, who, ownsStructured, end };
}

function startBackground(W: World, sid: string, cwd: string) {
  if (!cwd || !W.sessions.has(sid) || adapterMs() === null) return;
  const env = serverEnv(sessionHandle(sid), W.ownsStructured(sid));
  detach('bank: backlog sync:', [SCRIPT, 'backlog', 'sync', '--bg'], env ? { cwd, env } : { cwd });
}

async function lastAssistantText(W: World, sid: string): Promise<string> {
  try {
    const res = asRecord(await W.ctx.session.context?.({ sessionID: sid }));
    const msgs = Array.isArray(res.data) ? res.data : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = asRecord(msgs[i]);
      if (m.type !== 'assistant' || !Array.isArray(m.content)) continue;
      const text = m.content.map(p => (isRecord(p) && p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('');
      if (text.trim()) return text;
    }
  } catch (e) { reportError('bank: session context:', errorMessage(e), { event: 'session.context', sid }); }
  return '';
}

async function recordSessionStop(W: World, sid: string, s: SessionState) {
  const last = await lastAssistantText(W, sid);
  const ev = { hook_event_name: 'Stop', session_id: sid, cwd: s.dir, ...(last ? { last_assistant_message: last } : {}), ...(s.agent ? { agent: s.agent } : {}) };
  await W.bank(sid, s.dir, ev, 'ledger-hook', '--cli', 'opencode');
}

async function systemText(W: World, sid: string): Promise<string> {
  let t = W.sys.get(sid);
  if (t !== undefined) {
    const cached = W.sessions.get(sid);
    if (isServer() && !cached?.subagent && readSessionHandle(sid) !== (cached?.handle || '')) {
      W.sessions.delete(sid);
      W.sys.delete(sid);
    } else {
      return t;
    }
  }
  const { dir: cwd, child, subagent, context } = await W.session(sid), worker = child;
  startBackground(W, sid, cwd);
  const validContext = Array.isArray(context) && context.every((c): c is string => typeof c === 'string') ? context : null;
  const baseNames: string[] = validContext ?? ['glossary', 'glossary --inbox', 'protocol', 'rules'];
  const names = baseNames.includes('glossary') && !baseNames.includes('glossary --inbox')
    ? baseNames.flatMap(c => c === 'glossary' ? [c, 'glossary --inbox'] : [c])
    : baseNames;
  const parts = await Promise.all(worker
    ? [W.bank(sid, cwd, undefined, 'context', 'subagent', '--cli', 'opencode', ...(subagent ? [] : ['--worker']))]
    : names.map(c => W.bank(sid, cwd, undefined, 'context', ...c.split(' '))));
  const failed = parts.some(p => p === undefined);
  t = parts.filter((p): p is string => typeof p === 'string' && p !== '').join('\n\n');
  if (!failed && W.sessions.has(sid)) W.sys.set(sid, t);
  return t;
}

async function subagentStart(W: World, e: JsonObject) {
  try {
    const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
    const s = await W.session(sessionID);
    if (s.child && !W.subStarted.has(sessionID)) {
      W.subStarted.add(sessionID);
      const v = verdictOf(await W.bank(sessionID, s.dir, { hook_event_name: 'SubagentStart', session_id: sessionID, cwd: s.dir, ...W.who(sessionID, s) }, 'guard', 'run', 'subagent-start', '--cli', 'opencode'));
      if (v.systemMessage) W.tell(v.systemMessage);
      const system = Array.isArray(e.system) ? e.system : [];
      if (v.context) system.push({ type: 'text', text: v.context });
    }
  } catch (err) { reportError('bank: guard:', errorMessage(err), { event: 'SubagentStart', sid: typeof e.sessionID === 'string' ? e.sessionID : '' }); }
}

function hookContext(W: World) {
  return W.ctx.session.hook('context', async e => {
    const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
    dump('hook.context', { sessionID });
    const system = Array.isArray(e.system) ? e.system : [];
    const t = await systemText(W, sessionID);
    if (t) system.push({ type: 'text', text: t });
    const g = W.guards.get(sessionID);
    if (g) system.push({ type: 'text', text: g });
    await subagentStart(W, e);
  });
}

function hookPrompt(W: World) {
  return W.ctx.session.hook('prompt', async e => {
    let blocked: Error | undefined;
    try {
      const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
      const prompt = isRecord(e.prompt) ? e.prompt : undefined;
      const text = prompt?.text;
      if (typeof text !== 'string' || !text) return;
      dump('hook.prompt', { sessionID, prompt: e.prompt });
      const s = await W.session(sessionID);
      const promptEvent = { hook_event_name: 'UserPromptSubmit', session_id: sessionID, cwd: s.dir, prompt: text };
      const ledgerHook = W.bank(sessionID, s.dir, promptEvent, 'ledger-hook', '--cli', 'opencode')
        .catch(err => { reportError('bank: ledger-hook:', asRecord(err).message, { event: 'UserPromptSubmit', sid: sessionID }); });
      const [guardOut] = await Promise.all([
        W.bank(sessionID, s.dir, promptEvent, 'guard', 'run', 'prompt-submit', '--cli', 'opencode'),
        ledgerHook,
      ]);
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.kind === 'block') { blocked = new Error(v.text); throw blocked; }
      if (v.context && prompt) prompt.text = text + '\n\n' + v.context;
    } catch (err) { if (err === blocked && blocked) throw err; reportError('bank: guard:', errorMessage(err), { event: 'UserPromptSubmit', sid: typeof e.sessionID === 'string' ? e.sessionID : '' }); }
  });
}

function hookBeforeTool(W: World) {
  return W.ctx.tool.hook('execute.before', async e => {
    let blocked: Error | undefined;
    try {
      const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
      const tool = canonTool(e.tool), input = asRecord(e.input);
      if (tool === 'Bash' && (typeof input.command !== 'string' || !input.command)) return;
      dump('hook.tool.execute.before', { tool: e.tool, sessionID, input: e.input });
      const s = await W.session(sessionID), cwd = s.dir;
      W.verdicts.delete(sessionID);
      const [gitOut, guardOut] = await Promise.all([
        tool === 'Bash' ? bank(undefined, { tool_name: 'Bash', tool_input: { command: input.command }, cwd }, 'git-guard') : '',
        W.bank(sessionID, cwd, { hook_event_name: 'PreToolUse', session_id: sessionID, cwd, tool_name: tool, tool_input: canonInput(input), ...W.who(sessionID, s) }, 'guard', 'run', 'before-tool', '--cli', 'opencode'),
        tool === 'Bash' ? W.bank(sessionID, cwd, { hook_event_name: 'PreToolUse', session_id: sessionID, cwd, tool_name: 'Bash', tool_input: { command: input.command }, ...W.who(sessionID, s) }, 'ledger-hook', '--cli', 'opencode') : '',
      ]);
      let d: JsonObject = {};
      try { d = asRecord(asRecord(JSON.parse(gitOut ?? '')).hookSpecificOutput); } catch {}
      if (d.permissionDecision === 'deny') { blocked = new Error(typeof d.permissionDecisionReason === 'string' ? d.permissionDecisionReason : 'git-guard: denied'); throw blocked; }
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.kind !== 'block') return;
      W.verdicts.set(sessionID, { tool, resource: resourceOf(tool, input), ...v });
      blocked = new Error(v.text); throw blocked;
    } catch (err) { if (err === blocked && blocked) throw err; reportError('bank: guard:', errorMessage(err), { event: 'PreToolUse', sid: typeof e.sessionID === 'string' ? e.sessionID : '' }); }
  });
}

async function claimLeadWarning(W: World, sid: string, s: SessionState) {
  const tokens = W.lastTokens.get(sid);
  const limit = leadTokenLimit();
  if (s.subagent || W.warned.has(sid) || typeof tokens !== 'number' || typeof limit !== 'number' || !(tokens >= limit)) return undefined;
  W.warned.add(sid);
  const { context } = verdictOf(await W.bank(sid, s.dir, { hook_event_name: 'PostToolUse', cli: 'opencode', session_id: sid, cwd: s.dir, tokens }, 'context-check'));
  if (!context) W.warned.delete(sid);
  return context;
}

function hookAfterTool(W: World) {
  return W.ctx.tool.hook('execute.after', async e => {
    try {
      const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
      const tool = canonTool(e.tool), input = asRecord(e.input);
      dump('hook.tool.execute.after', { tool: e.tool, sessionID, input: e.input, status: e.status, result: e.result });
      const s = await W.session(sessionID), cwd = s.dir;
      const result = asRecord(e.result);
      const content = Array.isArray(result.content) ? result.content : null;
      const hasContent = content !== null;
      const tool_response = content ? content.flatMap(b => (isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n') : (typeof result.output === 'string' ? result.output : '');
      const metaStatus = asRecord(result.metadata).status;
      const status = typeof e.status === 'string' ? e.status : (typeof metaStatus === 'string' ? metaStatus : '');
      const isErr = isErrorResult(e) || status === 'error';
      const base = { hook_event_name: 'PostToolUse', session_id: sessionID, cwd, tool_name: tool, tool_input: canonInput(input), ...W.who(sessionID, s) };
      const appendText = (text: string | undefined) => {
        if (!text) return;
        const item = { type: 'text', text };
        if (content) { content.push(item); return; }
        if (isRecord(e.result)) e.result = { ...e.result, content: [item] };
        else e.result = { content: [item] };
      };
      const runGuards = !isErr && hasContent && !(tool === 'Bash' && (typeof input.command !== 'string' || !input.command));
      if (!runGuards) {
        const [handoff] = await Promise.all([
          claimLeadWarning(W, sessionID, s),
          isErr && tool === 'Bash' ? W.bank(sessionID, cwd, { ...base, hook_event_name: 'PostToolUseFailure', error: tool_response }, 'ledger-hook', '--cli', 'opencode') : '',
        ]);
        appendText(handoff);
        return;
      }
      const payload = { ...base, tool_response };
      let ledgerResp: JsonObject | string = tool_response;
      if (e.tool === 'subagent') {
        const obj: JsonObject = { ...(isRecord(result.output) ? result.output : {}), ...(isRecord(result.metadata) ? result.metadata : {}) };
        if (!obj.sessionID) {
          const sidMatch = tool_response.match(/sessionID:\s*(ses_[A-Za-z0-9]+)/);
          if (sidMatch) obj.sessionID = sidMatch[1];
        }
        ledgerResp = obj;
      }
      const [guardOut, handoff] = await Promise.all([
        W.bank(sessionID, cwd, payload, 'guard', 'run', 'after-tool', '--cli', 'opencode'),
        claimLeadWarning(W, sessionID, s),
        tool === 'Bash' || e.tool === 'subagent' ? W.bank(sessionID, cwd, { ...payload, tool_response: ledgerResp }, 'ledger-hook', '--cli', 'opencode') : '',
      ]);
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.context) appendText(v.context);
      appendText(handoff);
    } catch (err) { reportError('bank: guard:', errorMessage(err), { event: 'PostToolUse', sid: typeof e.sessionID === 'string' ? e.sessionID : '' }); }
  });
}

function hookPermission(W: World) {
  return W.ctx.permission.hook('evaluate', async e => {
    const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
    dump('hook.permission.evaluate', { sessionID, action: e.action, resources: e.resources, effect: e.effect });
    const v = W.verdicts.get(sessionID);
    const resources = Array.isArray(e.resources) ? e.resources : [];
    if (!v || canonTool(e.action) !== v.tool || !resources.includes(v.resource)) return;
    W.verdicts.delete(sessionID);
    e.effect = 'deny';
    e.message = v.text;
  });
}

function hookCompaction(W: World) {
  return W.ctx.session.hook('compaction', async e => {
    const sessionID = typeof e.sessionID === 'string' ? e.sessionID : '';
    dump('hook.compaction', { sessionID });
    W.guards.delete(sessionID); W.sys.delete(sessionID); W.sessions.delete(sessionID);
  });
}

function watchShutdown(W: World, signal: AbortSignal) {
  return (async () => {
    for await (const raw of W.ctx.event.subscribe({ signal })) {
      if (signal.aborted) break;
      const e = asRecord(raw);
      if (e.type === 'location.shutdown') { dump('event.location.shutdown', e); W.end(); }
    }
  })().catch(err => {
    if (signal.aborted || asRecord(err).name === 'AbortError') return;
    reportError('bank: events:', asRecord(err).message, { event: 'events' });
  });
}

function watchTurns(W: World, signal: AbortSignal) {
  return (async () => {
    for await (const raw of W.ctx.event.subscribe({ signal })) {
      if (signal.aborted) break;
      const e = asRecord(raw);
      const props = asRecord(e.properties), data = asRecord(e.data);
      const sidRaw = props.sessionID || data.sessionID;
      if (typeof sidRaw !== 'string' || !sidRaw) continue;
      const sid = sidRaw;
      dump('event.' + String(e.type), e);
      const tokRaw = data.tokens || props.tokens;
      const tok = asRecord(tokRaw);
      if (e.type === 'session.step.ended' && tokRaw) W.lastTokens.set(sid, num(tok.input) + num(asRecord(tok.cache).read) + num(asRecord(tok.cache).write));
      if (e.type === 'session.inbox.enqueued') {
        const p = asRecord(asRecord(data.item).payload), m = asRecord(p.metadata);
        if (m.source === 'subagent' && (m.state === 'completed' || m.state === 'failed')) {
          const s = await W.session(sid);
          if (signal.aborted) break;
          await W.bank(sid, s.dir, { hook_event_name: 'SubagentStop', session_id: sid, cwd: s.dir, agent_id: m.childID, agent_type: m.agent, status: m.state, last_assistant_message: typeof p.text === 'string' ? p.text : '' }, 'ledger-hook', '--cli', 'opencode');
        }
        continue;
      }
      if (e.type === 'session.compaction.ended') {
        const s = await W.session(sid);
        if (!s.subagent) await W.bank(sid, s.dir, { hook_event_name: 'PreCompact', session_id: sid, cwd: s.dir }, 'context-check');
        W.guards.delete(sid); W.lastTokens.delete(sid); W.warned.delete(sid);
        continue;
      }
      if (e.type === 'session.created' || e.type === 'session.execution.started') { await W.session(sid); continue; }
      if (e.type !== 'session.execution.succeeded') continue;
      const s = await W.session(sid);
      if (signal.aborted) break;
      if (!s.subagent) {
        let res: unknown;
        try { res = JSON.parse((await W.bank(sid, s.dir, { hook_event_name: 'opencode', session_id: sid, cwd: s.dir, tokens: W.warned.has(sid) ? undefined : W.lastTokens.get(sid) }, 'context-check')) ?? ''); } catch {}
        const extra = asRecord(asRecord(res).hookSpecificOutput).additionalContext;
        if (typeof extra === 'string' && extra) W.guards.set(sid, extra); else W.guards.delete(sid);
        if (typeof extra === 'string' && extra) await claimLeadWarning(W, sid, s);
      }
      if (signal.aborted) break;
      if (!s.subagent) await recordSessionStop(W, sid, s);
    }
  })().catch(err => {
    if (signal.aborted || asRecord(err).name === 'AbortError') return;
    reportError('bank: events:', asRecord(err).message, { event: 'events' });
  });
}

async function setup(ctx: PluginCtx) {
  const W = newWorld(ctx);
  const ac = new AbortController();
  const regs: unknown[] = [];
  for (const h of [hookContext, hookPrompt, hookBeforeTool, hookAfterTool, hookPermission, hookCompaction]) regs.push(await h(W));
  const tasks = [watchShutdown(W, ac.signal), watchTurns(W, ac.signal)];
  return async () => {
    ac.abort();
    for (const r of regs) {
      try {
        if (typeof r === 'function') await r();
        else {
          const reg = asRecord(r);
          if (typeof reg.dispose === 'function') await reg.dispose();
        }
      } catch {}
    }
    await Promise.allSettled(tasks);
  };
}

export default { id: 'memory-bank', setup };
