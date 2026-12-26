// Guard dispatcher limits: once-per-session notice markers, dispatch deadline and env overrides.
import { writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cfg } from '../../infra/config.ts';

export const DISPATCH_TIMEOUT_MS = () => cfg('timeouts.guard_dispatch_ms');

const safe = (v: unknown) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '');

const marker = (sid: unknown, key: unknown) => { const s = safe(sid), k = safe(key); return s && k ? join(tmpdir(), `bank-guard-error-${s}-${k}`) : ''; };
export const unclaimed = (sid: unknown, key: unknown) => { const m = marker(sid, key); return !!m && !existsSync(m); };
export function claim(sid: unknown, key: unknown) { const m = marker(sid, key); if (m) try { writeFileSync(m, '', { flag: 'wx' }); } catch {} }

export async function withDeadline<T>(promise: Promise<T> | T, ms: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ timedOut: true }>(ok => { t = setTimeout(() => ok({ timedOut: true }), ms); });
  try { return await Promise.race([Promise.resolve(promise).then(value => ({ timedOut: false as const, value })), late]); } finally { clearTimeout(t); }
}
