import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { after } from 'node:test';

const live = new Set<Proc>();

export function killTree(child: ChildProcess, sig: NodeJS.Signals = 'SIGKILL') {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
}

process.on('exit', () => { for (const c of live) killTree(c); });
after(() => { for (const c of live) killTree(c); });

export interface ProcOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  t?: { after: (fn: () => void) => void };
  input?: string | Buffer;
  inputDelayMs?: number;
  limitMs?: number;
}

export interface ProcResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
}

export type Proc = Omit<ChildProcess, 'stdout' | 'stderr'> & {
  stdout: Readable;
  stderr: Readable;
  done: Promise<ProcResult>;
  out: () => string;
  err: () => string;
};

export function spawnProc(cmd: string, args: string[], { cwd, env, t, input, inputDelayMs = 0, limitMs }: ProcOpts = {}): Proc {
  const child = spawn(cmd, args, { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true }) as Proc;
  live.add(child);
  const timers: ReturnType<typeof setTimeout>[] = [];
  child.once('close', () => { live.delete(child); for (const h of timers) clearTimeout(h); });
  if (input !== undefined) {
    const stdin = child.stdin as Writable;
    stdin.on('error', () => {});
    timers.push(setTimeout(() => stdin.end(input), inputDelayMs));
  }
  if (limitMs !== undefined) timers.push(setTimeout(() => killTree(child), limitMs));
  let out = '', err = '';
  child.stdout?.on('data', (d: Buffer) => { out += d; });
  child.stderr?.on('data', (d: Buffer) => { err += d; });
  child.done = new Promise((res, rej) => {
    child.once('error', rej);
    child.once('close', (code, signal) => res({ code, signal, out, err }));
  });
  child.done.catch(() => {});
  child.out = () => out;
  child.err = () => err;
  t?.after(() => killTree(child));
  return child;
}
