import { existsSync, readFileSync } from 'node:fs';

const fxCache = new Map();
export const fx = kind => {
  let v = fxCache.get(kind);
  if (!v) {
    const raw = JSON.parse(readFileSync(new URL(`./fixtures/${kind}.json`, import.meta.url), 'utf8'));
    v = raw && typeof raw === 'object' && Object.hasOwn(raw, 'data') ? raw.data : raw;
    fxCache.set(kind, v);
  }
  return structuredClone(v);
};

export const REC_SID = fx('hook.context').sessionID;

const makeSubscribe = subs => ({ signal }: { signal?: AbortSignal } = {}) => {
  const sub = { q: [], wake: null, signal, waiting: false, done: false };
  subs.push(sub);
  if (signal) {
    if (signal.aborted) {
      sub.done = true;
      return { async *[Symbol.asyncIterator]() {} };
    }
    signal.addEventListener('abort', () => { sub.done = true; sub.wake?.(); }, { once: true });
  }
  return {
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          if (sub.signal?.aborted) return;
          while (sub.q.length) {
            if (sub.signal?.aborted) return;
            yield sub.q.shift();
          }
          if (sub.signal?.aborted) return;
          await new Promise(f => { sub.waiting = true; sub.wake = f; });
          sub.waiting = false;
        }
      } finally {
        sub.done = true;
        sub.waiting = false;
      }
    },
  };
};

export const ev = (type, sessionID, data = {}) => {
  const rec = existsSync(new URL(`./fixtures/event.${type}.json`, import.meta.url)) ? fx(`event.${type}`) : fx('event.session.execution.started');
  return { ...rec, type, data: { ...rec.data, sessionID, ...data } };
};

export async function withEnv(patch, fn) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function pollUntil(pred, { timeoutMs = Number(process.env.BANK_TEST_WAIT_MS) || 10000, intervalMs = Number(process.env.BANK_TEST_POLL_MS) || 10 } = {}) {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const v = await pred();
    if (v) return v;
    await new Promise(f => setTimeout(f, intervalMs));
  }
  return await pred();
}

export function makeCtx({ directory, get, context, subs = [] }: any = {}) {
  const hooks: Record<string, any> = {}, tools: Record<string, any> = {}, perms: Record<string, any> = {};
  const subscribe = makeSubscribe(subs);
  const emit = e => {
    for (const sub of subs) {
      if (sub.done) continue;
      sub.q.push(e);
      sub.waiting = false;
      sub.wake?.();
    }
  };
  const ctx = {
    location: { directory },
    session: {
      hook: (n, f) => { hooks[n] = f; },
      get: get ?? (async () => ({ ...fx('session.get'), location: { directory } })),
      context: context ?? (async () => fx('session.context')),
    },
    tool: { hook: (n, f) => { tools[n] = f; } },
    permission: { hook: (n, f) => { perms[n] = f; } },
    event: { subscribe },
  };
  return { ctx, hooks, tools, perms, emit, subs };
}

export async function loadPlugin(opts: any = {}) {
  const { url = './bank.js', ...ctxOpts } = opts;
  const { default: plugin } = await import(url);
  const h = makeCtx(ctxOpts);
  const dispose = await plugin.setup(h.ctx);
  return { ...h, dispose };
}

export async function contextText(p, sid) {
  const e = { sessionID: sid, system: [] };
  await p.hooks.context(e);
  return e.system.map(x => x.text).join('\n');
}

export const afterTool = (p, tool, input, extra = {}, sid = REC_SID) => {
  const e = { tool, sessionID: sid, input, status: 'completed', result: { content: [{ type: 'text', text: 'out' }] }, ...extra };
  return p.tools['execute.after'](e).then(() => e);
};
