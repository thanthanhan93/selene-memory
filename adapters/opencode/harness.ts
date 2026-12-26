import { existsSync, readFileSync } from 'node:fs';

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const asRecord = (v: unknown): JsonObject => (isRecord(v) ? v : {});

const fxCache = new Map<string, JsonObject>();
export const fx = (kind: string): JsonObject => {
  let v = fxCache.get(kind);
  if (!v) {
    const raw: unknown = JSON.parse(readFileSync(new URL(`./fixtures/${kind}.json`, import.meta.url), 'utf8'));
    const rec = asRecord(raw);
    v = Object.hasOwn(rec, 'data') && isRecord(rec.data) ? rec.data : rec;
    fxCache.set(kind, v);
  }
  return structuredClone(v);
};

const hookContextFx = fx('hook.context');
export const REC_SID: string = typeof hookContextFx.sessionID === 'string' ? hookContextFx.sessionID : '';

interface Sub {
  q: unknown[];
  wake: (() => void) | null;
  signal?: AbortSignal;
  waiting: boolean;
  done: boolean;
}

const makeSubscribe = (subs: Sub[]) => ({ signal }: { signal?: AbortSignal } = {}) => {
  const sub: Sub = { q: [], wake: null, signal, waiting: false, done: false };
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
          await new Promise<void>(f => { sub.waiting = true; sub.wake = f; });
          sub.waiting = false;
        }
      } finally {
        sub.done = true;
        sub.waiting = false;
      }
    },
  };
};

export const ev = (type: string, sessionID: string, data: JsonObject = {}): JsonObject => {
  const rec = existsSync(new URL(`./fixtures/event.${type}.json`, import.meta.url)) ? fx(`event.${type}`) : fx('event.session.execution.started');
  return { ...rec, type, data: { ...asRecord(rec.data), sessionID, ...data } };
};

export async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    const v = patch[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function pollUntil<T>(pred: () => Promise<T | null | undefined> | T | null | undefined, { timeoutMs = Number(process.env.BANK_TEST_WAIT_MS) || 10000, intervalMs = Number(process.env.BANK_TEST_POLL_MS) || 10 }: { timeoutMs?: number; intervalMs?: number } = {}): Promise<T | null | undefined> {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const v = await pred();
    if (v) return v;
    await new Promise<void>(f => setTimeout(f, intervalMs));
  }
  return await pred();
}

type Hook = (e: JsonObject) => unknown;

interface CtxOptions {
  directory?: string;
  get?: () => Promise<unknown>;
  context?: () => Promise<unknown>;
  subs?: Sub[];
}

export function makeCtx({ directory, get, context, subs = [] }: CtxOptions = {}) {
  const hooks: Record<string, Hook> = {}, tools: Record<string, Hook> = {}, perms: Record<string, Hook> = {};
  const subscribe = makeSubscribe(subs);
  const emit = (e: unknown) => {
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
      hook: (n: string, f: Hook) => { hooks[n] = f; },
      get: get ?? (async () => ({ ...fx('session.get'), location: { directory } })),
      context: context ?? (async () => fx('session.context')),
    },
    tool: { hook: (n: string, f: Hook) => { tools[n] = f; } },
    permission: { hook: (n: string, f: Hook) => { perms[n] = f; } },
    event: { subscribe },
  };
  return { ctx, hooks, tools, perms, emit, subs };
}

export async function loadPlugin(opts: CtxOptions & { url?: string } = {}) {
  const { url = './bank.js', ...ctxOpts } = opts;
  const mod: unknown = await import(url);
  const plugin = asRecord(asRecord(mod).default);
  const setup = plugin.setup;
  if (typeof setup !== 'function') throw new Error('plugin has no setup');
  const h = makeCtx(ctxOpts);
  const dispose = await setup(h.ctx);
  return { ...h, dispose };
}

export async function contextText(p: { hooks: Record<string, Hook> }, sid: string): Promise<string> {
  const e = { sessionID: sid, system: [] as Array<{ type: string; text: string }> };
  await p.hooks.context(e);
  return e.system.map(x => x.text).join('\n');
}

export const afterTool = async (p: { tools: Record<string, Hook> }, tool: string, input: unknown, extra: JsonObject = {}, sid = REC_SID) => {
  const e = { tool, sessionID: sid, input, status: 'completed', result: { content: [{ type: 'text', text: 'out' }] }, ...extra };
  await p.tools['execute.after'](e);
  return e;
};
