import { spawn } from 'node:child_process';
import { after } from 'node:test';

const live = new Set();

/** @param {import('node:child_process').ChildProcess} child @param {NodeJS.Signals} [sig] */
export function killTree(child, sig = 'SIGKILL') {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
}

process.on('exit', () => { for (const c of live) killTree(c); });
after(() => { for (const c of live) killTree(c); });

/**
 * @typedef {{ cwd?: string, env?: NodeJS.ProcessEnv, t?: { after: (fn: () => void) => void }, input?: string | Buffer, inputDelayMs?: number, limitMs?: number }} ProcOpts
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, out: string, err: string }} ProcResult
 * @typedef {Omit<import('node:child_process').ChildProcess, 'stdout' | 'stderr'> & { stdout: import('node:stream').Readable, stderr: import('node:stream').Readable, done: Promise<ProcResult>, out: () => string, err: () => string }} Proc
 * @param {string} cmd @param {string[]} args @param {ProcOpts} [opts] @returns {Proc}
 */
export function spawnProc(cmd, args, { cwd, env, t, input, inputDelayMs = 0, limitMs } = {}) {
  const child = /** @type {Proc} */ (spawn(cmd, args, { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true }));
  live.add(child);
  /** @type {ReturnType<typeof setTimeout>[]} */
  const timers = [];
  child.once('close', () => { live.delete(child); for (const h of timers) clearTimeout(h); });
  if (input !== undefined) {
    const stdin = /** @type {import('node:stream').Writable} */ (child.stdin);
    stdin.on('error', () => {});
    timers.push(setTimeout(() => stdin.end(input), inputDelayMs));
  }
  if (limitMs !== undefined) timers.push(setTimeout(() => killTree(child), limitMs));
  let out = '', err = '';
  child.stdout?.on('data', (/** @type {Buffer} */ d) => { out += d; });
  child.stderr?.on('data', (/** @type {Buffer} */ d) => { err += d; });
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
