// Guard dispatcher limits: once-per-session notice markers, dispatch deadline, env overrides. Used by: bin/feature/guard/guard-dispatch.mjs.
import { writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cfg } from '../../infra/config.mjs';

export const DISPATCH_TIMEOUT_MS = () => cfg('timeouts.guard_dispatch_ms');

/** @param {unknown} v */
const safe = v => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '');

/** @param {unknown} sid @param {unknown} key */
const marker = (sid, key) => { const s = safe(sid), k = safe(key); return s && k ? join(tmpdir(), `bank-guard-error-${s}-${k}`) : ''; };
/** @param {unknown} sid @param {unknown} key */
export const unclaimed = (sid, key) => { const m = marker(sid, key); return !!m && !existsSync(m); };
/** @param {unknown} sid @param {unknown} key */
export function claim(sid, key) { const m = marker(sid, key); if (m) try { writeFileSync(m, '', { flag: 'wx' }); } catch {} }

/**
 * @template T
 * @param {Promise<T> | T} promise
 * @param {number} ms
 * @returns {Promise<{ timedOut: true } | { timedOut: false, value: T }>}
 */
export async function withDeadline(promise, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let t;
  const late = new Promise(ok => { t = setTimeout(ok, ms, { timedOut: true }); });
  try { return await Promise.race([Promise.resolve(promise).then(value => ({ timedOut: /** @type {const} */ (false), value })), late]); } finally { clearTimeout(t); }
}
