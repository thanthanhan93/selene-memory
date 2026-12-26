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

const allowed = (name: string) => ENV_ALLOW_NAMES.includes(name) || ENV_ALLOW_PREFIXES.some(p => name.startsWith(p));

function allowedEnv(source: NodeJS.ProcessEnv = process.env, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && allowed(k)) out[k] = v;
  const tag = process.env[RUN_ID_ENV];
  if (tag !== undefined && out[RUN_ID_ENV] === undefined) out[RUN_ID_ENV] = tag;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k]; else out[k] = v;
  }
  return out;
}

interface DetachOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string | undefined>;
  stdio?: import('node:child_process').StdioOptions;
  spawnFn?: typeof spawn;
}

export function spawnDetached(cmd: string, args: string[], { cwd, env, extraEnv, stdio = 'ignore', spawnFn = spawn }: DetachOpts = {}) {
  return spawnFn(cmd, args, { ...(cwd ? { cwd } : {}), detached: true, stdio, env: allowedEnv(env ?? process.env, extraEnv) });
}

export function detachBg(cmd: string, args: string[], { input, onError = () => {}, stdio, ...rest }: DetachOpts & { input?: string; onError?: (e: Error) => void } = {}): import('node:child_process').ChildProcess | null {
  try {
    const c = spawnDetached(cmd, args, { ...rest, stdio: stdio ?? (input !== undefined ? ['pipe', 'ignore', 'ignore'] : 'ignore') });
    c.on('error', onError);
    if (input !== undefined) {
      c.stdin?.on('error', () => {});
      c.stdin?.end(input);
    }
    c.unref?.();
    return c;
  } catch (e) { onError(e as Error); return null; }
}
