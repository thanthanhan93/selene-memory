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
