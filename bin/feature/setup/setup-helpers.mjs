import { mkdirSync, writeFileSync, chmodSync, symlinkSync, readFileSync, accessSync, statSync, constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { SCRIPT, snapshotTree, tmp as kitTmp, spawnBank } from '../../testkit.mjs';

export { SCRIPT };
export const ROOT_DIR = join(dirname(SCRIPT), '..');
export const PSTACK_PIN = readFileSync(join(ROOT_DIR, 'prompts', 'pstack', 'version'), 'utf8').trim();
/** @param {string} [prefix] */
export const tmp = (prefix = 'setup-t-') => kitTmp(prefix);

/** @param {string} n */
export const bin = n => {
  if (n === 'node') return dirname(process.execPath);
  for (const d of (process.env.PATH || '').split(':')) {
    if (!d) continue;
    const p = join(d, n);
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return d; } catch {}
  }
  return '';
};

export const BASE = [...new Set([bin('node'), bin('git'), '/usr/bin', '/bin'].filter(Boolean))].join(':');

let cleanPathDir = '';
export const cleanPath = () => {
  if (cleanPathDir) return cleanPathDir;
  const d = tmp();
  for (const n of ['node', 'git']) symlinkSync(join(bin(n), n), join(d, n));
  return (cleanPathDir = d);
};

let claudeDirCache = '';
export const claudeBin = () => {
  if (claudeDirCache) return claudeDirCache;
  const d = tmp();
  const f = join(d, 'claude');
  writeFileSync(f, [
    '#!/bin/sh',
    '[ -n "$STUB_CLAUDE_LOG" ] && echo "$@" >> "$STUB_CLAUDE_LOG"',
    '[ "$1 $2" = "plugin list" ] && [ -n "$STUB_CLAUDE_LIST" ] && printf \'%s\\n\' "$STUB_CLAUDE_LIST"',
    '[ "$1 $2 $3" = "plugin marketplace list" ] && [ -n "$STUB_CLAUDE_MKTS" ] && printf \'%s\\n\' "$STUB_CLAUDE_MKTS"',
    '[ -n "$STUB_CLAUDE_FAIL" ] && [ "$1 $2" = "$STUB_CLAUDE_FAIL" ] && exit 1',
    'exit 0',
  ].join('\n') + '\n');
  chmodSync(f, 0o755);
  return (claudeDirCache = d);
};

let agyDirCache = '';
export const agyBin = () => {
  if (agyDirCache) return agyDirCache;
  const d = tmp();
  const f = join(d, 'agy');
  writeFileSync(f, [
    '#!/bin/sh',
    '[ -n "$STUB_AGY_LOG" ] && echo "$@" >> "$STUB_AGY_LOG"',
    'if [ "$1 $2 $3" = "plugin list --json" ]; then',
    '  [ "$STUB_AGY_FAIL_LIST" = "1" ] && exit 1',
    '  printf \'%s\\n\' "${STUB_AGY_LIST:-[]}"',
    '  exit 0',
    'fi',
    '[ -n "$STUB_AGY_FAIL" ] && [ "$1 $2" = "$STUB_AGY_FAIL" ] && exit 1',
    'exit 0',
  ].join('\n') + '\n');
  chmodSync(f, 0o755);
  return (agyDirCache = d);
};

/** @param {string} home @param {Record<string, string>} [extra] @param {string} [path] */
export const mkEnv = (home, extra = {}, path = BASE) => {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.ORCA_USER_DATA_PATH;
  Object.assign(env, { HOME: home, PATH: path }, extra);
  return /** @type {NodeJS.ProcessEnv} */ (Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)));
};

/** @param {NodeJS.ProcessEnv} env @param {...string} a */
export const run = (env, ...a) => spawnBank(a, { env });

/**
 * @param {string} home
 * @param {{ bank?: string, log?: string, list?: string, mkts?: string, fail?: string, agy?: { log?: string, list?: string, fail?: string, failList?: boolean } | null, extra?: Record<string, string>, base?: string }} [opts]
 */
export const claudeEnv = (home, { bank = join(home, 'bank'), log = '', list = '', mkts = '', fail = '', agy = null, extra = {}, base = BASE } = {}) => {
  const dirs = [];
  /** @type {Record<string, string>} */
  const envExtra = {
    MEMORY_BANK: bank,
    STUB_CLAUDE_LOG: log,
    STUB_CLAUDE_LIST: list,
    STUB_CLAUDE_MKTS: mkts,
    STUB_CLAUDE_FAIL: fail,
  };
  dirs.push(claudeBin());
  if (agy) {
    dirs.push(agyBin());
    envExtra.STUB_AGY_LOG = agy.log ?? '';
    envExtra.STUB_AGY_LIST = agy.list ?? '[]';
    envExtra.STUB_AGY_FAIL = agy.fail ?? '';
    envExtra.STUB_AGY_FAIL_LIST = agy.failList ? '1' : '';
  }
  if (base) dirs.push(base);
  return mkEnv(home, { ...envExtra, ...extra }, dirs.join(':'));
};

/** @param {string} home @param {string} [ver] @param {string} [scriptBody] @param {string} [claudeDir] */
export const seedPinnedPstack = (home, ver = PSTACK_PIN, scriptBody = 'console.log("ok");\n', claudeDir = join(home, '.claude')) => {
  const cacheDir = join(claudeDir, 'plugins/cache/pstack-claude/pstack', ver);
  const scriptDir = join(cacheDir, 'skills/poteto-mode/scripts');
  mkdirSync(scriptDir, { recursive: true });
  writeFileSync(join(scriptDir, 'check-playbooks.mjs'), scriptBody);
  mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(claudeDir, 'plugins/installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'pstack@pstack-claude': [{ scope: 'user', version: ver, installPath: cacheDir }] },
  }));
  return cacheDir;
};

/** @param {string} home @param {{ source: string, url: string, ref: string }} [source] */
export const seedMarketplace = (home, source = { source: 'git', url: 'https://github.com/michael-denyer/pstack-claude.git', ref: `v${PSTACK_PIN}` }) => {
  mkdirSync(join(home, '.claude/plugins'), { recursive: true });
  writeFileSync(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({
    'pstack-claude': { source, installLocation: join(home, '.claude/plugins/marketplaces/pstack-claude') },
  }));
};

/** @param {string} home @param {string} [ver] */
export const seedAgyPstack = (home, ver = PSTACK_PIN) => {
  const dir = join(home, '.gemini/config/plugins/pstack');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'pstack', version: ver }));
};

/** @returns {{ configDir: string, skills: string, vars: Record<string, string>, snapshot: () => Record<string, string>[] }} a caller's config folders outside the temp HOME, with `skills` linked elsewhere as in an Orca profile */
export const callerConfig = () => {
  const configDir = tmp('caller-claude-'), skills = tmp('caller-skills-'), xdg = tmp('caller-xdg-');
  mkdirSync(join(skills, 'user-skill'));
  writeFileSync(join(skills, 'user-skill', 'SKILL.md'), '# user skill\n');
  symlinkSync(join(ROOT_DIR, 'prompts', 'commands', 'handoff'), join(skills, 'handoff'));
  symlinkSync(skills, join(configDir, 'skills'));
  return {
    configDir,
    skills,
    vars: { CLAUDE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: xdg },
    snapshot: () => [configDir, skills, xdg].map(d => snapshotTree(d)),
  };
};
