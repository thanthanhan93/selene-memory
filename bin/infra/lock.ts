// Lock infra: owns the background lock folder, stale checks and withLock retries.
import { mkdirSync, writeFileSync, readFileSync, statSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { cfg } from './config.ts';

const LOCK_NAME = 'bg.lock';
export const lockPath = (dir: string, ...rest: string[]) => join(dir, LOCK_NAME, ...rest);

function isPidDead(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ESRCH'; }
}

function lockAlive(dir: string, age: number, stale: number): boolean {
  const holder = lockPid(dir);
  return !(holder !== null && isPidDead(holder)) && (holder !== null || age <= stale);
}

export function takeLock(dir: string, now: number = Date.now(), pid: number = process.pid, stale: number = cfg('timeouts.lock_stale_ms')) {
  const lock = lockPath(dir);
  for (let i = 0; i < 5; i++) {
    try { mkdirSync(dir, { recursive: true }); } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'EEXIST') continue;
      throw e;
    }
    let made = false;
    try { mkdirSync(lock); made = true; } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue;
      if (code !== 'EEXIST') return false;
    }
    if (made) {
      try { writeFileSync(join(lock, 'owner'), randomUUID()); writeFileSync(join(lock, 'pid'), String(pid)); return true; }
      catch { rmSync(lock, { recursive: true, force: true }); return false; }
    }
    let age: number; try { age = now - statSync(lock).mtimeMs; } catch { continue; }
    if (lockAlive(dir, age, stale)) return false;
    const moved = join(dir, `${LOCK_NAME}.stale-${process.pid}-${Date.now()}-${randomUUID()}`);
    try { renameSync(lock, moved); } catch { return false; }
    rmSync(moved, { recursive: true, force: true });
  }
  return false;
}
export function lockToken(dir: string): string | null {
  try { return readFileSync(lockPath(dir, 'owner'), 'utf8'); } catch { return null; }
}
function lockPid(dir: string): number | null {
  try { const n = Number(readFileSync(lockPath(dir, 'pid'), 'utf8')); return Number.isInteger(n) && n > 0 ? n : null; } catch { return null; }
}
export function releaseLock(dir: string, token: string | null): void { if (token && lockToken(dir) === token) rmSync(lockPath(dir), { recursive: true, force: true }); }
export function refreshLock(dir: string, token: string | null, now: number = Date.now(), pid: number = process.pid): boolean {
  if (!token || lockToken(dir) !== token) return false;
  const t = now / 1000;
  try {
    if (pid !== null && lockPid(dir) !== pid) writeFileSync(lockPath(dir, 'pid'), String(pid));
    utimesSync(lockPath(dir), t, t);
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code !== 'ENOENT') console.error(`bank: refreshLock: ${err?.message}`);
    return false;
  }
}

export function withLock<T>(dir: string, fn: () => T, { waitMs, staleMs, pollMs, label = dir }: { waitMs: number; staleMs: number; pollMs: number; label?: string }): T {
  const until = Date.now() + waitMs;
  while (!takeLock(dir, Date.now(), process.pid, staleMs)) {
    if (Date.now() > until) throw new Error(`${label}: lock held by another writer (${lockPath(dir)})`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
  const token = lockToken(dir);
  try { return fn(); } finally { releaseLock(dir, token); }
}
