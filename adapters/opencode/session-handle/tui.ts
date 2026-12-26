import { existsSync, linkSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SID_RE = /^[A-Za-z0-9_.:-]{4,128}$/;
let seq = 0;

const bankRoot = () => {
  if (process.env.MEMORY_BANK) return process.env.MEMORY_BANK;
  try { return realpathSync(join(homedir(), '.config', 'luna-bank', 'bank')); } catch {}
  return join(homedir(), 'bank');
};

function writeSessionHandle(sid: string, handle: string) {
  const bankDir = bankRoot();
  if (!bankDir || !existsSync(bankDir)) return false;
  const cache = join(bankDir, '.cache');
  const ignore = join(cache, '.gitignore');
  const dir = join(cache, 'opencode-session-handles');
  const file = join(dir, `${sid}.json`);
  if (existsSync(file)) return true;
  const tmpFile = `${file}.${process.pid}.${++seq}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
    const payload = JSON.stringify({ sessionId: sid, handle, writtenAt: new Date().toISOString() }, null, 1) + '\n';
    writeFileSync(tmpFile, payload, { flag: 'wx' });
    try {
      linkSync(tmpFile, file);
    } finally {
      try { rmSync(tmpFile, { force: true }); } catch {}
    }
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code === 'EEXIST') return true;
    console.error('bank: session-handle:', err instanceof Error ? err.message : err);
    return false;
  }
}

interface TuiData {
  parentID?: unknown;
  sessionID?: unknown;
}
interface TuiDataEvent {
  details?: { data?: TuiData };
  data?: TuiData;
}
interface TuiCtx {
  data?: {
    listen?: (cb: (event: TuiDataEvent) => void) => unknown;
    get?: (sid: string) => TuiData | undefined;
    root?: (sid: string) => string | undefined;
  };
  ui?: {
    router?: {
      current?: () => { type?: string; sessionID?: unknown } | undefined;
    };
  };
}

function setup(ctx: TuiCtx) {
  const handle = String(process.env.ORCA_TERMINAL_HANDLE || '').trim();
  const listen = ctx?.data?.listen;
  const routerCurrent = ctx?.ui?.router?.current;
  if (!handle || !HANDLE_RE.test(handle) || typeof listen !== 'function' || typeof routerCurrent !== 'function') {
    return () => {};
  }
  const data = ctx.data;
  const seen = new Set<string>();
  const children = new Set<string>();
  let disposed = false;
  const isChild = (sid: string): boolean => {
    if (children.has(sid)) return true;
    try {
      if (data?.get?.(sid)?.parentID) return true;
      if (typeof data?.root === 'function') {
        const root = data.root(sid);
        if (root && root !== sid) return true;
      }
    } catch {}
    return false;
  };
  const bindCurrent = () => {
    if (disposed) return;
    try {
      const route = routerCurrent.call(ctx.ui?.router);
      if (route?.type !== 'session') return;
      const sid = route.sessionID;
      if (typeof sid !== 'string' || !SID_RE.test(sid) || seen.has(sid) || isChild(sid)) return;
      if (writeSessionHandle(sid, handle)) seen.add(sid);
    } catch (err) {
      console.error('bank: session-handle:', err instanceof Error ? err.message : err);
    }
  };
  try {
    bindCurrent();
    const unsub = listen.call(data, e => {
      if (disposed) return;
      try {
        const d = e?.details?.data ?? e?.data;
        if (d?.parentID && typeof d.sessionID === 'string') children.add(d.sessionID);
      } catch {}
      bindCurrent();
    });
    const tickMs = Math.max(10, Number(process.env.BANK_TUI_TICK_MS) || 200);
    const timer = setInterval(bindCurrent, tickMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => {
      disposed = true;
      clearInterval(timer);
      try { if (typeof unsub === 'function') unsub(); } catch {}
    };
  } catch (e) {
    console.error('bank: session-handle:', e instanceof Error ? e.message : e);
    return () => {};
  }
}

export default { id: 'bank-session-handle', setup };
