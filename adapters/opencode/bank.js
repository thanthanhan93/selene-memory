// opencode v2 plugin for the memory bank; opencode loads only .js/.ts plugin files.
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detachBg } from '../../bin/infra/detach.mjs';

const REAL_URL = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
const SCRIPT = fileURLToPath(new URL('../../bin/bank.mjs', REAL_URL));
const CONFIG_PATH = fileURLToPath(new URL('../../config/defaults.json', REAL_URL));

let cachedCfg;
const adapterCfg = () => {
  if (cachedCfg !== undefined) return cachedCfg;
  try {
    const file = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')), t = file?.timeouts;
    if (typeof t?.adapter_ms?.default !== 'number') throw new Error('missing adapter_ms');
    const roleWaitMs = typeof t?.role_map_wait_ms?.default === 'number' ? t.role_map_wait_ms.default : 0;
    return (cachedCfg = { adapterMs: t.adapter_ms.default, roleWaitMs, leadTokens: file.context?.lead_handoff_tokens?.default });
  } catch (e) {
    console.error('bank: config:', e instanceof Error ? e.message : e);
    return (cachedCfg = null);
  }
};
const adapterMs = () => adapterCfg()?.adapterMs ?? null;
const leadTokenLimit = () => {
  const n = Number(process.env.BANK_CTX_LEAD_HANDOFF_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : adapterCfg()?.leadTokens;
};

const dispatched = () => process.env.BANK_DISPATCH === '1';
const isServer = () => process.argv.includes('serve');
const serverEnv = handle => {
  if (!isServer()) return undefined;
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  delete env.ORCA_AGENT_SESSION_ID;
  if (handle) env.ORCA_TERMINAL_HANDLE = handle;
  return env;
};

/**
 * @param {string | undefined} cwd
 * @param {string} prefix
 * @param {unknown} detail
 */
const reportError = (cwd, prefix, detail) => {
  const msg = String(detail ?? '').replace(/\s+/g, ' ').trim();
  console.error(prefix, msg);
};

const bankEnv = (env, cwd, input, ...a) => {
  const c0 = adapterCfg();
  if (c0 === null) return Promise.resolve(undefined);
  const needsRoleWait = a[0] === 'context'
    && (env ? env.ORCA_TERMINAL_HANDLE : process.env.ORCA_TERMINAL_HANDLE)
    && process.env.ORCA_AGENT_LAUNCH;
  const extraWait = needsRoleWait ? (Number(process.env.BANK_ROLE_MAP_WAIT_MS) || c0.roleWaitMs) : 0;
  const timeout = (Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || c0.adapterMs) + extraWait;
  return new Promise(ok => {
    const c = execFile('node', [SCRIPT, ...a], { cwd, encoding: 'utf8', timeout, ...(env ? { env } : {}) }, (e, out) => {
      if (e) reportError(cwd, 'bank:', e.message, { event: input?.hook_event_name || a[0], sid: input?.session_id });
      ok(e ? undefined : out.trim());
    });
    c.stdin.on('error', () => {});
    c.stdin.end(JSON.stringify(input));
  });
};
const bank = (cwd, input, ...a) => bankEnv(serverEnv(''), cwd, input, ...a);

const dumpTo = process.env.BANK_DUMP_EVENTS;
const dump = (kind, data) => {
  if (!dumpTo) return;
  try {
    mkdirSync(dumpTo, { recursive: true });
    writeFileSync(join(dumpTo, `${String(readdirSync(dumpTo).length + 1).padStart(3, '0')}-${kind}.json`), JSON.stringify({ kind, data }, null, 2));
  } catch (e) { console.error('bank: dump:', e.message); }
};

const bankRoot = () => {
  if (process.env.MEMORY_BANK) return process.env.MEMORY_BANK;
  try { return realpathSync(join(homedir(), '.config', 'luna-bank', 'bank')); } catch {}
  return join(homedir(), 'bank');
};

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;
const readSessionHandle = (sid, bankDir = bankRoot()) => {
  if (typeof sid !== 'string' || !SID_RE.test(sid) || !bankDir) return '';
  const file = join(bankDir, '.cache', 'opencode-session-handles', `${sid}.json`);
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') reportError(undefined, 'bank: session-handle:', err?.message, { event: 'session-handle', sid });
    return '';
  }
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) && typeof v.handle === 'string' && HANDLE_RE.test(v.handle) ? v.handle : '';
  } catch (e) {
    reportError(undefined, 'bank: session-handle:', e instanceof Error ? e.message : e, { event: 'session-handle', sid });
    return '';
  }
};
const sessionHandle = sid => (isServer() ? readSessionHandle(sid) : process.env.ORCA_TERMINAL_HANDLE);

const canonTool = name => /^(shell|bash)$/i.test(name) ? 'Bash' : /^subagent$/i.test(name) ? 'Agent' : String(name).replace(/^./, c => c.toUpperCase());
const canonInput = input => Object.fromEntries(Object.entries(input ?? {}).map(([k, v]) => [k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), v]));
const resourceOf = (tool, input) => tool === 'Bash' ? input?.command : (input?.filePath ?? input?.path ?? input?.file_path);
/** @returns {{ kind: 'none' | 'block', text?: string, context?: string, systemMessage?: string }} */
const verdictOf = out => {
  let r;
  try { r = JSON.parse(out); } catch { return { kind: 'none' }; }
  const h = r?.hookSpecificOutput;
  const sys = typeof r?.systemMessage === 'string' && r.systemMessage ? r.systemMessage : undefined;
  const d = h?.permissionDecision ?? (r?.decision === 'block' ? 'deny' : undefined), text = h?.permissionDecisionReason ?? r?.reason ?? 'guard: blocked (no reason given)';
  const context = typeof h?.additionalContext === 'string' && h.additionalContext ? h.additionalContext : undefined;
  return { kind: d === 'deny' ? 'block' : 'none', text, ...(context ? { context } : {}), ...(sys ? { systemMessage: sys } : {}) };
};
// Failed call marker: opencode shell result.metadata.exit is 0 on success and 1 on failure (probed 2026-11-07 on the shell tool).
const isErrorResult = e => Number.isFinite(e?.result?.metadata?.exit) && e.result.metadata.exit !== 0;

const detach = (prefix, args, opts, input) => {
  detachBg('node', args, { ...opts, ...(input !== undefined ? { input: JSON.stringify(input) } : {}), onError: e => reportError(opts?.cwd, prefix, e.message, { event: args[1] }) });
};

function newWorld(ctx) {
  const W = { ctx, sessions: new Map(), pendingSessions: new Map(), sys: new Map(), guards: new Map(), lastTokens: new Map(), warned: new Set(), verdicts: new Map(), subStarted: new Set() };
  W.tell = text => console.error('bank: guard:', text);
  const resolveRole = async (cwd, sid) => {
    const handle = sessionHandle(sid);
    if (!handle && !process.env.ORCA_AGENT_SESSION_ID) return null;
    try {
      const out = await W.bank(sid, cwd, undefined, 'context', 'role', '--session', sid);
      return out ? JSON.parse(out) : null;
    } catch { return null; }
  };
  W.bank = (sid, cwd, input, ...a) => bankEnv(serverEnv(sessionHandle(sid)), cwd, input, ...a);
  W.session = sid => {
    const cached = W.sessions.get(sid);
    if (cached) {
      if (isServer() && !cached.subagent && readSessionHandle(sid) !== (cached.handle || '')) {
        W.sessions.delete(sid);
        W.sys.delete(sid);
      } else {
        return Promise.resolve(cached);
      }
    }
    const pending = W.pendingSessions.get(sid);
    if (pending) return pending;
    const p = (async () => {
      try {
        const res = await ctx.session.get({ sessionID: sid }), d = res?.location?.directory;
        dump('session.get', res);
        if (d) {
          const handle = isServer() ? readSessionHandle(sid) : '';
          let s;
          if (res.parentID) {
            s = { dir: d, child: true, topLevel: false, subagent: true, agent: res.agent };
          } else if (handle || (!isServer() && sessionHandle(sid)) || process.env.ORCA_AGENT_SESSION_ID) {
            const r = await resolveRole(d, sid);
            const worker = r?.mode === 'worker' ? true : (r?.hit ? false : (!sessionHandle(sid) && dispatched()));
            s = { dir: d, child: worker, topLevel: worker, subagent: false, agent: worker ? (r?.role || res.agent) : res.agent, context: Array.isArray(r?.context) ? r.context : null, ...(isServer() ? { handle } : {}) };
          } else {
            s = { dir: d, child: dispatched(), topLevel: dispatched(), subagent: false, agent: res.agent, ...(isServer() ? { handle: '' } : {}) };
          }
          W.sessions.set(sid, s);
          return s;
        }
      } catch (e) { reportError(ctx.location?.directory, 'bank: session dir:', e.message, { event: 'session.get', sid }); }
      return { dir: ctx.location?.directory || process.cwd(), child: false };
    })();
    W.pendingSessions.set(sid, p);
    return p.finally(() => W.pendingSessions.delete(sid));
  };
  W.who = (sid, s) => s.child ? { agent_id: sid, ...(s.agent ? { agent_type: s.agent } : {}), ...(s.topLevel ? { top_level_worker: true } : {}) } : {};
  W.end = () => {
    if (adapterMs() === null) return;
    try {
      const env = serverEnv('');
      detachBg('node', [SCRIPT, 'sync', '--bg'], { ...(env ? { env } : {}), onError: err => reportError(undefined, 'bank: sync:', err.message, { event: 'location.shutdown' }) });
    } catch (err) { reportError(undefined, 'bank: sync:', err.message, { event: 'location.shutdown' }); }
  };
  return W;
}

function startBackground(W, sid, cwd) {
  if (!cwd || !W.sessions.has(sid) || adapterMs() === null) return;
  const env = serverEnv(sessionHandle(sid));
  detach('bank: backlog sync:', [SCRIPT, 'backlog', 'sync', '--bg'], env ? { cwd, env } : { cwd });
}

async function lastAssistantText(W, sid) {
  try {
    const res = await W.ctx.session.context?.({ sessionID: sid });
    const msgs = Array.isArray(res?.data) ? res.data : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.type !== 'assistant' || !Array.isArray(m.content)) continue;
      const text = m.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
      if (text.trim()) return text;
    }
  } catch (e) { reportError(undefined, 'bank: session context:', e.message, { event: 'session.context', sid }); }
  return '';
}

async function recordSessionStop(W, sid, s) {
  const last = await lastAssistantText(W, sid);
  const ev = { hook_event_name: 'Stop', session_id: sid, cwd: s.dir, ...(last ? { last_assistant_message: last } : {}), ...(s.agent ? { agent: s.agent } : {}) };
  await W.bank(sid, s.dir, ev, 'ledger-hook', '--cli', 'opencode');
}

async function systemText(W, sid) {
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
  const baseNames = Array.isArray(context) ? context : ['glossary', 'glossary --inbox', 'protocol', 'rules'];
  const names = baseNames.includes('glossary') && !baseNames.includes('glossary --inbox')
    ? baseNames.flatMap(c => c === 'glossary' ? [c, 'glossary --inbox'] : [c])
    : baseNames;
  const parts = await Promise.all(worker
    ? [W.bank(sid, cwd, undefined, 'context', 'subagent', '--cli', 'opencode', ...(subagent ? [] : ['--worker']))]
    : names.map(c => W.bank(sid, cwd, undefined, 'context', ...c.split(' '))));
  const failed = parts.some(p => p === undefined);
  t = parts.filter(Boolean).join('\n\n');
  if (!failed && W.sessions.has(sid)) W.sys.set(sid, t);
  return t;
}

async function subagentStart(W, e) {
  try {
    const s = await W.session(e.sessionID);
    if (s.child && !W.subStarted.has(e.sessionID)) {
      W.subStarted.add(e.sessionID);
      const v = verdictOf(await W.bank(e.sessionID, s.dir, { hook_event_name: 'SubagentStart', session_id: e.sessionID, cwd: s.dir, ...W.who(e.sessionID, s) }, 'guard', 'run', 'subagent-start', '--cli', 'opencode'));
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.context) e.system.push({ type: 'text', text: v.context });
    }
  } catch (err) { reportError(undefined, 'bank: guard:', err.message, { event: 'SubagentStart', sid: e.sessionID }); }
}

function hookContext(W) {
  return W.ctx.session.hook('context', async e => {
    dump('hook.context', { sessionID: e.sessionID });
    const t = await systemText(W, e.sessionID);
    if (t) e.system.push({ type: 'text', text: t });
    const g = W.guards.get(e.sessionID);
    if (g) e.system.push({ type: 'text', text: g });
    await subagentStart(W, e);
  });
}

function hookPrompt(W) {
  return W.ctx.session.hook('prompt', async e => {
    let blocked;
    try {
      const text = e.prompt?.text;
      if (typeof text !== 'string' || !text) return;
      dump('hook.prompt', { sessionID: e.sessionID, prompt: e.prompt });
      const s = await W.session(e.sessionID);
      const promptEvent = { hook_event_name: 'UserPromptSubmit', session_id: e.sessionID, cwd: s.dir, prompt: text };
      const ledgerHook = W.bank(e.sessionID, s.dir, promptEvent, 'ledger-hook', '--cli', 'opencode')
        .catch(err => { reportError(undefined, 'bank: ledger-hook:', err?.message, { event: 'UserPromptSubmit', sid: e.sessionID }); });
      const [guardOut] = await Promise.all([
        W.bank(e.sessionID, s.dir, promptEvent, 'guard', 'run', 'prompt-submit', '--cli', 'opencode'),
        ledgerHook,
      ]);
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.kind === 'block') { blocked = new Error(v.text); throw blocked; }
      if (v.context) e.prompt.text = text + '\n\n' + v.context;
    } catch (err) { if (err === blocked && blocked) throw err; reportError(undefined, 'bank: guard:', err.message, { event: 'UserPromptSubmit', sid: e.sessionID }); }
  });
}

function hookBeforeTool(W) {
  return W.ctx.tool.hook('execute.before', async e => {
    let blocked;
    try {
      const tool = canonTool(e.tool), input = e.input ?? {};
      if (tool === 'Bash' && (typeof input.command !== 'string' || !input.command)) return;
      dump('hook.tool.execute.before', { tool: e.tool, sessionID: e.sessionID, input: e.input });
      const s = await W.session(e.sessionID), cwd = s.dir;
      W.verdicts.delete(e.sessionID);
      const [gitOut, guardOut] = await Promise.all([
        tool === 'Bash' ? bank(undefined, { tool_name: 'Bash', tool_input: { command: input.command }, cwd }, 'git-guard') : '',
        W.bank(e.sessionID, cwd, { hook_event_name: 'PreToolUse', session_id: e.sessionID, cwd, tool_name: tool, tool_input: canonInput(input), ...W.who(e.sessionID, s) }, 'guard', 'run', 'before-tool', '--cli', 'opencode'),
        tool === 'Bash' ? W.bank(e.sessionID, cwd, { hook_event_name: 'PreToolUse', session_id: e.sessionID, cwd, tool_name: 'Bash', tool_input: { command: input.command }, ...W.who(e.sessionID, s) }, 'ledger-hook', '--cli', 'opencode') : '',
      ]);
      let d; try { d = JSON.parse(gitOut)?.hookSpecificOutput; } catch {}
      if (d?.permissionDecision === 'deny') { blocked = new Error(d.permissionDecisionReason ?? 'git-guard: denied'); throw blocked; }
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.kind !== 'block') return;
      W.verdicts.set(e.sessionID, { tool, resource: resourceOf(tool, input), ...v });
      blocked = new Error(v.text); throw blocked;
    } catch (err) { if (err === blocked && blocked) throw err; reportError(undefined, 'bank: guard:', err.message, { event: 'PreToolUse', sid: e.sessionID }); }
  });
}

async function claimLeadWarning(W, sid, s) {
  const tokens = W.lastTokens.get(sid);
  if (s.child || W.warned.has(sid) || !(tokens >= leadTokenLimit())) return undefined;
  W.warned.add(sid);
  const { context } = verdictOf(await W.bank(sid, s.dir, { hook_event_name: 'PostToolUse', session_id: sid, cwd: s.dir, tokens }, 'context-check'));
  if (!context) W.warned.delete(sid);
  return context;
}

function hookAfterTool(W) {
  return W.ctx.tool.hook('execute.after', async e => {
    try {
      const tool = canonTool(e.tool), input = e.input ?? {};
      dump('hook.tool.execute.after', { tool: e.tool, sessionID: e.sessionID, input: e.input, status: e.status, result: e.result });
      const s = await W.session(e.sessionID), cwd = s.dir;
      const hasContent = Array.isArray(e.result?.content);
      const tool_response = hasContent ? e.result.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : (typeof e.result?.output === 'string' ? e.result.output : '');
      const status = typeof e?.status === 'string' ? e.status : (typeof e?.result?.metadata?.status === 'string' ? e.result.metadata.status : '');
      const isErr = isErrorResult(e) || status === 'error';
      const base = { hook_event_name: 'PostToolUse', session_id: e.sessionID, cwd, tool_name: tool, tool_input: canonInput(input), ...W.who(e.sessionID, s) };
      const runGuards = !isErr && hasContent && !(tool === 'Bash' && (typeof input.command !== 'string' || !input.command));
      if (!runGuards) {
        if (isErr && tool === 'Bash') await W.bank(e.sessionID, cwd, { ...base, hook_event_name: 'PostToolUseFailure', error: tool_response }, 'ledger-hook', '--cli', 'opencode');
        return;
      }
      const payload = { ...base, tool_response };
      const ledgerResp = e.tool === 'subagent' ? { ...(e.result?.output && typeof e.result.output === 'object' ? e.result.output : {}), ...(e.result?.metadata && typeof e.result.metadata === 'object' ? e.result.metadata : {}) } : tool_response;
      if (e.tool === 'subagent' && !ledgerResp.sessionID) {
        const sidMatch = tool_response.match(/sessionID:\s*(ses_[A-Za-z0-9]+)/);
        if (sidMatch) ledgerResp.sessionID = sidMatch[1];
      }
      const [guardOut, handoff] = await Promise.all([
        W.bank(e.sessionID, cwd, payload, 'guard', 'run', 'after-tool', '--cli', 'opencode'),
        claimLeadWarning(W, e.sessionID, s),
        tool === 'Bash' || e.tool === 'subagent' ? W.bank(e.sessionID, cwd, { ...payload, tool_response: ledgerResp }, 'ledger-hook', '--cli', 'opencode') : '',
      ]);
      const v = verdictOf(guardOut);
      if (v.systemMessage) W.tell(v.systemMessage);
      if (v.context) e.result.content.push({ type: 'text', text: v.context });
      if (handoff) e.result.content.push({ type: 'text', text: handoff });
    } catch (err) { reportError(undefined, 'bank: guard:', err.message, { event: 'PostToolUse', sid: e.sessionID }); }
  });
}

function hookPermission(W) {
  return W.ctx.permission.hook('evaluate', async e => {
    dump('hook.permission.evaluate', { sessionID: e.sessionID, action: e.action, resources: e.resources, effect: e.effect });
    const v = W.verdicts.get(e.sessionID);
    if (!v || canonTool(e.action) !== v.tool || !(e.resources ?? []).includes(v.resource)) return;
    W.verdicts.delete(e.sessionID);
    e.effect = 'deny';
    e.message = v.text;
  });
}

function hookCompaction(W) {
  return W.ctx.session.hook('compaction', async e => {
    dump('hook.compaction', { sessionID: e.sessionID });
    W.guards.delete(e.sessionID); W.sys.delete(e.sessionID); W.sessions.delete(e.sessionID);
  });
}

function watchShutdown(W, signal) {
  return (async () => {
    for await (const e of W.ctx.event.subscribe({ signal })) {
      if (signal.aborted) break;
      if (e.type === 'location.shutdown') { dump('event.location.shutdown', e); W.end(); }
    }
  })().catch(err => {
    if (signal.aborted || err?.name === 'AbortError') return;
    reportError(undefined, 'bank: events:', err.message, { event: 'events' });
  });
}

function watchTurns(W, signal) {
  return (async () => {
    for await (const e of W.ctx.event.subscribe({ signal })) {
      if (signal.aborted) break;
      const sid = e.properties?.sessionID || e.data?.sessionID;
      if (!sid) continue;
      dump('event.' + e.type, e);
      const tok = e.data?.tokens || e.properties?.tokens;
      if (e.type === 'session.step.ended' && tok) W.lastTokens.set(sid, (tok.input || 0) + (tok.cache?.read || 0) + (tok.cache?.write || 0));
      if (e.type === 'session.inbox.enqueued') {
        const p = e.data?.item?.payload, m = p?.metadata;
        if (m?.source === 'subagent' && (m.state === 'completed' || m.state === 'failed')) {
          const s = await W.session(sid);
          if (signal.aborted) break;
          await W.bank(sid, s.dir, { hook_event_name: 'SubagentStop', session_id: sid, cwd: s.dir, agent_id: m.childID, agent_type: m.agent, status: m.state, last_assistant_message: p?.text ?? '' }, 'ledger-hook', '--cli', 'opencode');
        }
        continue;
      }
      if (e.type === 'session.compaction.ended') {
        const s = await W.session(sid);
        if (!s.child) await W.bank(sid, s.dir, { hook_event_name: 'PreCompact', session_id: sid, cwd: s.dir }, 'context-check');
        W.guards.delete(sid); W.lastTokens.delete(sid); W.warned.delete(sid);
        continue;
      }
      if (e.type === 'session.created' || e.type === 'session.execution.started') { await W.session(sid); continue; }
      if (e.type !== 'session.execution.succeeded') continue;
      const s = await W.session(sid);
      if (signal.aborted) break;
      if (!s.child) {
        let res; try { res = JSON.parse(await W.bank(sid, s.dir, { hook_event_name: 'opencode', session_id: sid, cwd: s.dir, tokens: W.warned.has(sid) ? undefined : W.lastTokens.get(sid) }, 'context-check')); } catch {}
        const extra = res?.hookSpecificOutput?.additionalContext;
        if (extra) W.guards.set(sid, extra); else W.guards.delete(sid);
        if (extra) await claimLeadWarning(W, sid, s);
      }
      if (signal.aborted) break;
      if (!s.subagent) await recordSessionStop(W, sid, s);
    }
  })().catch(err => {
    if (signal.aborted || err?.name === 'AbortError') return;
    reportError(undefined, 'bank: events:', err.message, { event: 'events' });
  });
}

async function setup(ctx) {
  const W = newWorld(ctx);
  const ac = new AbortController();
  const regs = [];
  for (const h of [hookContext, hookPrompt, hookBeforeTool, hookAfterTool, hookPermission, hookCompaction]) regs.push(await h(W));
  const tasks = [watchShutdown(W, ac.signal), watchTurns(W, ac.signal)];
  return async () => {
    ac.abort();
    for (const r of regs) {
      try {
        if (typeof r === 'function') await r();
        else if (typeof r?.dispose === 'function') await r.dispose();
      } catch {}
    }
    await Promise.allSettled(tasks);
  };
}

export default { id: 'memory-bank', setup };
