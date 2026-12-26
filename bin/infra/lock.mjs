// Lock infra: owns the background lock folder, stale checks and withLock retries.
import { mkdirSync, writeFileSync, readFileSync, statSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { cfg } from './config.mjs';

const LOCK_NAME = 'bg.lock';
/** @param {string} dir @param {...string} rest */
export const lockPath = (dir, ...rest) => join(dir, LOCK_NAME, ...rest);

/** @param {number} pid */
function isPidDead(pid) {
  try { process.kill(pid, 0); return false; }
  catch (e) { return /** @type {NodeJS.ErrnoException} */ (e)?.code === 'ESRCH'; }
}

/** @param {string} dir @param {number} age @param {number} stale */
function lockAlive(dir, age, stale) {
  const holder = lockPid(dir);
  return !(holder !== null && isPidDead(holder)) && (holder !== null || age <= stale);
}

/** @param {string} dir @param {number} [now] @param {number} [pid] @param {number} [stale] */
export function takeLock(dir, now = Date.now(), pid = process.pid, stale = cfg('timeouts.lock_stale_ms')) {
  const lock = lockPath(dir);
  for (let i = 0; i < 5; i++) {
    try { mkdirSync(dir, { recursive: true }); } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
      if (code === 'ENOENT' || code === 'EEXIST') continue;
      throw e;
    }
    let made = false;
    try { mkdirSync(lock); made = true; } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
      if (code === 'ENOENT') continue;
      if (code !== 'EEXIST') return false;
    }
    if (made) {
      try { writeFileSync(join(lock, 'owner'), randomUUID()); writeFileSync(join(lock, 'pid'), String(pid)); return true; }
      catch { rmSync(lock, { recursive: true, force: true }); return false; }
    }
    let age; try { age = now - statSync(lock).mtimeMs; } catch { continue; }
    if (lockAlive(dir, age, stale)) return false;
    const moved = join(dir, `${LOCK_NAME}.stale-${process.pid}-${Date.now()}-${randomUUID()}`);
    try { renameSync(lock, moved); } catch { return false; }
    rmSync(moved, { recursive: true, force: true });
  }
  return false;
}
/** @param {string} dir */
export function lockToken(dir) {
  try { return readFileSync(lockPath(dir, 'owner'), 'utf8'); } catch { return null; }
}
/** @param {string} dir */
function lockPid(dir) {
  try { const n = Number(readFileSync(lockPath(dir, 'pid'), 'utf8')); return Number.isInteger(n) && n > 0 ? n : null; } catch { return null; }
}
/** @param {string} dir @param {string | null} token */
export function releaseLock(dir, token) { if (token && lockToken(dir) === token) rmSync(lockPath(dir), { recursive: true, force: true }); }
/** @param {string} dir @param {string | null} token @param {number} [now] @param {number} [pid] */
export function refreshLock(dir, token, now = Date.now(), pid = process.pid) {
  if (!token || lockToken(dir) !== token) return false;
  const t = now / 1000;
  try {
    if (pid !== null && lockPid(dir) !== pid) writeFileSync(lockPath(dir, 'pid'), String(pid));
    utimesSync(lockPath(dir), t, t);
    return true;
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err?.code !== 'ENOENT') console.error(`bank: refreshLock: ${err?.message}`);
    return false;
  }
}

/** @template T @param {string} dir @param {() => T} fn @param {{ waitMs: number, staleMs: number, pollMs: number, label?: string }} opts @returns {T} */
export function withLock(dir, fn, { waitMs, staleMs, pollMs, label = dir }) {
  const until = Date.now() + waitMs;
  while (!takeLock(dir, Date.now(), process.pid, staleMs)) {
    if (Date.now() > until) throw new Error(`${label}: lock held by another writer (${lockPath(dir)})`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
  const token = lockToken(dir);
  try { return fn(); } finally { releaseLock(dir, token); }
}
