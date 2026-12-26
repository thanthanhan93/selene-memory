// Orca CLI infra: runs orca JSON calls with timeouts and parses their errors.
import { execFile, execFileSync } from 'node:child_process';
import { cfg } from './config.mjs';

/** @param {string} raw @returns {any} */
function parseResult(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && 'result' in parsed ? parsed.result : null;
}

/** @param {string} raw @returns {string} */
function extractOrcaError(raw) {
  if (!raw.trim()) return '';
  try {
    const parsed = JSON.parse(raw);
    const msg = parsed?.error?.message ?? parsed?.message;
    return typeof msg === 'string' ? msg.trim() : '';
  } catch {
    return '';
  }
}

/** @param {string[]} args @param {{ timeout?: number, env?: NodeJS.ProcessEnv }} [opts] @returns {{ ok: true, result: any } | { ok: false, missing: boolean, message: string }} */
export function orcaCall(args, { timeout = cfg('timeouts.orca_ms'), env } = {}) {
  let raw = '';
  try {
    raw = execFileSync('orca', [...args, '--json'], {
      ...(env !== undefined ? { env } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      maxBuffer: 1 << 28,
    });
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException & { stdout?: string | Buffer, stderr?: string | Buffer }} */ (e);
    if (err.code === 'ENOENT') return { ok: false, missing: true, message: 'orca CLI not found on PATH' };
    const stdout = typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '';
    const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '';
    const message = extractOrcaError(stdout) || stderr.trim() || err.message || 'orca command failed';
    return { ok: false, missing: false, message };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, missing: false, message: 'orca returned invalid JSON' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, missing: false, message: 'orca returned unexpected JSON' };
  }
  if (parsed.ok === false) {
    const message = parsed.error?.message ?? parsed.message ?? 'orca command failed';
    return { ok: false, missing: false, message: String(message) };
  }
  return { ok: true, result: 'result' in parsed ? parsed.result : parsed };
}

/** @param {string[]} args @param {{ timeout?: number, env?: NodeJS.ProcessEnv }} [opts] @returns {any} */
export function orcaJson(args, { timeout = cfg('timeouts.orca_ms'), env } = {}) {
  let raw = '';
  try {
    raw = execFileSync('orca', [...args, '--json'], {
      ...(env !== undefined ? { env } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 1 << 28,
    });
  } catch {
    return null;
  }
  return parseResult(raw);
}

/** @param {string[]} args @param {{ timeout?: number, env?: NodeJS.ProcessEnv }} [opts] @returns {Promise<any>} */
export function orcaJsonAsync(args, { timeout = cfg('timeouts.orca_ms'), env } = {}) {
  return new Promise(resolve => {
    const child = execFile('orca', [...args, '--json'], {
      ...(env !== undefined ? { env } : {}),
      encoding: 'utf8',
      timeout,
      maxBuffer: 1 << 28,
    }, (err, stdout) => resolve(err ? null : parseResult(stdout)));
    child.stdin?.end();
  });
}
