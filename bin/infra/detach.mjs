// Detach infra: the one owner of detached child spawns and the env allowlist.
import { spawn } from 'node:child_process';

const RUN_ID_ENV = 'BANK_TEST_RUN_ID';

const ENV_ALLOW_NAMES = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TERM', 'LANG', 'TZ', 'PWD', 'SSH_AUTH_SOCK',
  'MEMORY_BANK', 'NO_COLOR', 'FORCE_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);

const ENV_ALLOW_PREFIXES = Object.freeze([
  'LC_', 'XDG_', 'GIT_', 'GH_', 'GITHUB_', 'NODE_', 'BANK_', 'ORCA_', 'CLAUDE', 'ANTHROPIC_',
  'NINEROUTER_', 'OLLAMA_', 'SA_', 'ANTIGRAVITY_', 'AGY', 'OPENCODE', 'AWS_', 'GOOGLE_', 'GEMINI_',
]);

/** @param {string} name */
const allowed = name => ENV_ALLOW_NAMES.includes(name) || ENV_ALLOW_PREFIXES.some(p => name.startsWith(p));

/**
 * @param {NodeJS.ProcessEnv} [source]
 * @param {Record<string, string | undefined>} [extra]
 * @returns {NodeJS.ProcessEnv}
 */
function allowedEnv(source = process.env, extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && allowed(k)) out[k] = v;
  const tag = process.env[RUN_ID_ENV];
  if (tag !== undefined && out[RUN_ID_ENV] === undefined) out[RUN_ID_ENV] = tag;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k]; else out[k] = v;
  }
  return out;
}

/**
 * @typedef {{ cwd?: string, env?: NodeJS.ProcessEnv, extraEnv?: Record<string, string | undefined>, stdio?: import('node:child_process').StdioOptions, spawnFn?: typeof spawn }} DetachOpts
 * @param {string} cmd
 * @param {string[]} args
 * @param {DetachOpts} [opts]
 */
export function spawnDetached(cmd, args, { cwd, env, extraEnv, stdio = 'ignore', spawnFn = spawn } = {}) {
  return spawnFn(cmd, args, { ...(cwd ? { cwd } : {}), detached: true, stdio, env: allowedEnv(env ?? process.env, extraEnv) });
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {DetachOpts & { input?: string, onError?: (e: Error) => void }} [opts]
 * @returns {import('node:child_process').ChildProcess | null}
 */
export function detachBg(cmd, args, { input, onError = () => {}, stdio, ...rest } = {}) {
  try {
    const c = spawnDetached(cmd, args, { ...rest, stdio: stdio ?? (input !== undefined ? ['pipe', 'ignore', 'ignore'] : 'ignore') });
    c.on('error', onError);
    if (input !== undefined) {
      c.stdin?.on('error', () => {});
      c.stdin?.end(input);
    }
    c.unref?.();
    return c;
  } catch (e) { onError(/** @type {Error} */ (e)); return null; }
}
