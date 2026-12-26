// Setup command: installs bank links, hooks, skills, plugins and pstack into the supported CLIs.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, dirname, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { styleText } from 'node:util';
import { BANK, HOME, CFG, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, underDir } from '../../infra/fs.ts';
import { gitMs, worktrees } from '../../infra/git.ts';
import { lockPath, lockToken, releaseLock, takeLock } from '../../infra/lock.ts';
import { AGY_HOOK_KEY, agyHooksFile, agyHookSpec } from '../../entity/agy-hooks.ts';
import { readGroups } from '../../entity/group-memory.ts';
import { check } from '../bank/check.ts';
import { pstackPinStep, pstackStep, pstackSheetsStep } from './setup-pstack.ts';
import { botsStep } from './setup-bots.ts';
import { pluginStep } from './setup-plugin.ts';
import { usageError } from '../../infra/help.ts';

const FRAMEWORK_SKILLS_DIR = join(ROOT, 'prompts', 'skills');
const FRAMEWORK_COMMANDS_DIR = join(ROOT, 'prompts', 'commands');
const OPENCODE_SESSION_HANDLE_PLUGIN = './bank-session-handle';

let dryMode = false;
let conflicts = 0;

const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR && process.env.NODE_DISABLE_COLORS !== '1');
/** @typedef {import('node:util').InspectColor | readonly import('node:util').InspectColor[]} ColorFormat */
/** @param {string | ColorFormat} fmt @param {string} txt */
const color = (fmt, txt) => (useColor ? styleText(/** @type {ColorFormat} */ (fmt), txt) : txt);

const FRAMEWORK_BIN_ENTRIES = ['bank.ts', 'bank.mjs'];

/** @param {string} raw */
function isFrameworkRoot(raw) {
  return existsSync(join(raw, 'prompts', 'pstack', 'version')) || FRAMEWORK_BIN_ENTRIES.some(f => existsSync(join(raw, 'bin', f)));
}

/** @param {string} absPath */
function frameworkRootOf(absPath) {
  const norm = resolve(absPath);
  for (const marker of ['/prompts/', '/adapters/', '/agent-skills/', '/commands/', '/agents/', '/pstack/', '/archive/']) {
    const i = norm.indexOf(marker);
    if (i > 0) {
      const root = norm.slice(0, i);
      if (isFrameworkRoot(root)) return root;
    }
  }
  for (const entry of FRAMEWORK_BIN_ENTRIES) {
    const suffix = `/bin/${entry}`;
    if (norm.endsWith(suffix)) {
      const root = norm.slice(0, -suffix.length);
      if (isFrameworkRoot(root)) return root;
    }
  }
  return '';
}

/** @param {string} path */
function linkTargetOf(path) {
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink()) return '';
    return resolve(dirname(path), readlinkSync(path));
  } catch { return ''; }
}

/** @param {string} path @returns {boolean} true for a link into another framework checkout, or a dangling link into this one */
export function ownedFrameworkLink(path) {
  const raw = linkTargetOf(path);
  if (!raw) return false;
  const root = frameworkRootOf(raw) || (isFrameworkRoot(raw) ? raw : '');
  return Boolean(root) && (realOrSelf(root) !== ROOT || !existsSync(raw));
}

/** @param {string} path @param {string} target true when path links to a framework bin entry replaced by target in the same checkout */
function legacyFrameworkEntryLink(path, target) {
  const targetRoot = frameworkRootOf(target);
  const raw = linkTargetOf(path);
  if (!targetRoot || !raw) return false;
  const rawRoot = frameworkRootOf(raw);
  if (!rawRoot || realOrSelf(rawRoot) !== realOrSelf(targetRoot)) return false;
  if (resolve(raw) === resolve(target)) return false;
  return FRAMEWORK_BIN_ENTRIES.some(entry => resolve(raw) === join(rawRoot, 'bin', entry));
}

/** @param {string} target */
export const commandLinkName = target => `${basename(dirname(target))}.md`;

/** @param {string} path @param {(target: string) => string} [nameOf] the name setup gives a link to `target` */
function staleFrameworkLink(path, nameOf = basename) {
  const raw = linkTargetOf(path);
  return Boolean(frameworkRootOf(raw)) && ownedFrameworkLink(path) && nameOf(raw) === basename(path);
}

/** @param {string} [dir] */
function realBankPath(dir = BANK) {
  try { if (existsSync(dir)) return realpathSync(dir); } catch {}
  return '';
}

/** @param {string} pathStr @param {string} prefix @param {string} replacement */
function replacePrefix(pathStr, prefix, replacement) {
  if (!pathStr || !prefix) return pathStr;
  if (pathStr === prefix) return replacement;
  const sepChar = pathStr.includes('\\') ? '\\' : '/';
  const prefixWithSep = prefix.endsWith(sepChar) ? prefix : prefix + sepChar;
  if (pathStr.startsWith(prefixWithSep)) return replacement + sepChar + pathStr.slice(prefixWithSep.length);
  return pathStr;
}

/** @param {string} p */
function shortPath(p) {
  if (!p || typeof p !== 'string') return p;
  const realBank = realBankPath();
  if (realBank) {
    const s = replacePrefix(p, realBank, '<bank>');
    if (s !== p) return s;
  }
  if (BANK) {
    const s = replacePrefix(p, BANK, '<bank>');
    if (s !== p) return s;
  }
  if (ROOT) {
    const s = replacePrefix(p, ROOT, '<repo>');
    if (s !== p) return s;
  }
  if (HOME) {
    const s = replacePrefix(p, HOME, '~');
    if (s !== p) return s;
  }
  return p;
}

/** @type {Record<string, string>} */
const STATUS_COLORS = {
  ok: 'green',
  updated: 'green',
  created: 'cyan',
  installed: 'cyan',
  relinked: 'yellow',
  removed: 'yellow',
  preserved: 'yellow',
  'would create': 'yellow',
  'would update': 'yellow',
  'would relink': 'yellow',
  'would remove': 'yellow',
  'would run': 'yellow',
  'would install': 'yellow',
  conflict: 'red',
  failed: 'red',
};

/** @param {string} st */
const colorStatus = st => {
  const c = STATUS_COLORS[st];
  return c ? color(c, st) : st;
};

let firstSection = true;
/** @param {string} title */
const section = title => {
  if (!firstSection) console.log();
  firstSection = false;
  console.log(color(['bold', 'cyan'], `[${title}]`));
};

/** @param {string} st @param {string} p @param {string} [t] */
const say = (st, p, t = '') => {
  const badge = colorStatus(st);
  const shortP = shortPath(p);
  const shortTarget = t ? ' -> ' + shortPath(t) : '';
  console.log(`${badge} ${shortP}${shortTarget}`);
};

/** @param {string} path @param {string} target @param {boolean} [isDir] */
function link(path, target, isDir = false) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (st) {
    let same = false;
    let rawMatches = false;
    try {
      same = st.isSymbolicLink() && realpathSync(path) === realpathSync(target);
      rawMatches = same && readlinkSync(path) === target;
    } catch {}
    if (rawMatches) return say('ok', path, target);
    if (st.isSymbolicLink() && (same || ownedFrameworkLink(path) || legacyFrameworkEntryLink(path, target))) {
      if (dryMode) return say('would relink', path, target);
      unlinkSync(path);
      symlinkSync(target, path, process.platform === 'win32' && isDir ? 'junction' : undefined);
      return say('relinked', path, target);
    }
    conflicts++;
    return say('conflict', path, target);
  }
  if (dryMode) return say('would create', path, target);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, process.platform === 'win32' && isDir ? 'junction' : undefined);
  return say('created', path, target);
}

/** @param {string} path @param {string} target */
function unlinkStale(path, target) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st?.isSymbolicLink()) return;
  const raw = linkTargetOf(path);
  if (!raw) return;
  let targetReal = '';
  try { targetReal = realpathSync(target); } catch { targetReal = realOrSelf(target); }
  let rawReal = '';
  try { rawReal = realpathSync(raw); } catch { rawReal = realOrSelf(raw); }
  if (raw !== resolve(target) && rawReal !== targetReal && !staleFrameworkLink(path)) return;
  if (dryMode) return say('would remove', path);
  unlinkSync(path);
  say('removed', path);
}

function bankSkeleton() {
  section('Core & Bank');
  if (existsSync(BANK)) say('ok', BANK);
  else if (dryMode) say('would create', BANK);
  else {
    mkdirSync(BANK, { recursive: true });
    spawnSync('git', ['init', '-q', BANK], { stdio: 'ignore', timeout: gitMs() });
    say('created', BANK);
  }
}

function configAndCliLinks() {
  link(join(CFG, 'framework'), ROOT, true);
  if (existsSync(BANK)) link(join(CFG, 'bank'), realpathSync(BANK), true);
  else say('would create', join(CFG, 'bank'), BANK);
  link(join(HOME, '.local', 'bin', 'bank'), join(ROOT, 'bin', 'bank.ts'));
  const lb = join(HOME, '.local', 'bin');
  if (!(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').includes(lb)) console.log('add to your shell profile: export PATH="$HOME/.local/bin:$PATH"');
}

/** @param {string} dest @param {string} target */
function isDirectSymlink(dest, target) {
  try {
    const st = lstatSync(dest);
    if (!st.isSymbolicLink()) return false;
    const raw = resolve(dirname(dest), readlinkSync(dest));
    return realpathSync(dest) === realpathSync(target) &&
      realpathSync(dirname(raw)) === realpathSync(dirname(target)) &&
      basename(raw) === basename(target);
  } catch { return false; }
}

/** @param {string} dest @param {string} target */
function linksTo(dest, target) {
  try {
    const st = lstatSync(dest);
    if (!st.isSymbolicLink()) return false;
    const raw = resolve(dirname(dest), readlinkSync(dest));
    if (raw === resolve(target)) return true;
    let rawReal = '';
    try { rawReal = realpathSync(raw); } catch { rawReal = join(realpathSync(dirname(raw)), basename(raw)); }
    let targetReal = '';
    try { targetReal = realpathSync(target); } catch { targetReal = join(realpathSync(dirname(target)), basename(target)); }
    return rawReal === targetReal;
  } catch { return false; }
}

function globalInstructionsStep() {
  section('Global Instructions');
  const target = join(ROOT, 'prompts', 'global', 'CLAUDE.md');
  if (!existsSync(target)) { say('skipped', 'global instructions', 'this checkout has no prompts/global/CLAUDE.md'); return; }
  const bankFile = join(BANK, 'config', 'CLAUDE.md');
  const geminiMd = join(HOME, '.gemini', 'GEMINI.md');
  for (const dest of [join(HOME, '.claude', 'CLAUDE.md'), geminiMd]) {
    if (dest === geminiMd && !existsSync(join(HOME, '.gemini'))) { say('skipped', dest, '~/.gemini absent'); continue; }
    let st = null;
    try { st = lstatSync(dest); } catch {}
    if (!st) {
      if (dryMode) { say('would create', dest, target); continue; }
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(target, dest);
      say('created', dest, target);
      continue;
    }
    if (st.isSymbolicLink()) {
      if (isDirectSymlink(dest, target)) { say('ok', dest, target); continue; }
      if (linksTo(dest, bankFile) || ownedFrameworkLink(dest)) {
        if (dryMode) { say('would relink', dest, target); continue; }
        unlinkSync(dest);
        symlinkSync(target, dest);
        say('relinked', dest, target);
        continue;
      }
    }
    conflicts++;
    say('conflict', dest, target);
  }
}

/** @param {string} dir @returns {[string, string][]} */
function skillDirs(dir) {
  /** @type {[string, string][]} */
  const out = [];
  /** @param {string} d @param {number} depth */
  const walk = (d, depth) => {
    if (depth > 5) return;
    let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(d, e.name);
      let isDir; try { isDir = lstatSync(p).isDirectory(); } catch { continue; }
      if (!isDir) continue;
      if (existsSync(join(p, 'SKILL.md'))) out.push([e.name, p]); else walk(p, depth + 1);
    }
  };
  walk(dir, 0);
  return out;
}

export function frameworkSkills(dirs: string | string[] = [FRAMEWORK_SKILLS_DIR, FRAMEWORK_COMMANDS_DIR]) {
  return (Array.isArray(dirs) ? dirs : [dirs]).flatMap(skillDirs);
}

/** @returns {Map<string, string>} */
export const opencodeAgentLinks = () => {
  const dir = join(ROOT, 'prompts', 'agents');
  return new Map(readdirSync(dir).filter(f => f.endsWith('.md')).map(f => [f, join(dir, f)]));
};

/** @returns {Map<string, string>} */
export const opencodeCommandLinks = () => new Map(frameworkSkills(FRAMEWORK_COMMANDS_DIR).map(([name, dir]) => [`${name}.md`, join(dir, 'SKILL.md')]));

/** @param {NodeJS.ProcessEnv} [env] @param {string} [home] */
export const skillsHome = (env = process.env, home = HOME) => {
  const d = cfg('paths.claude_config_dir', env);
  return d ? join(d, 'skills') : join(home, '.claude', 'skills');
};

/** @param {string} dir @param {Set<string>} live @param {(target: string) => string} [nameOf] @returns {string[]} */
function removeStaleFrameworkLinks(dir, live, nameOf = basename) {
  /** @type {string[]} */
  const removed = [];
  if (!existsSync(dir)) return removed;
  for (const name of readdirSync(dir)) {
    if (live.has(name)) continue;
    const p = join(dir, name);
    if (!staleFrameworkLink(p, nameOf)) continue;
    removed.push(p);
    if (dryMode) { say('would remove', p); continue; }
    unlinkSync(p);
    say('removed', p);
  }
  return removed;
}

/** @param {string[]} dirs @param {string[]} targets @param {Set<string>} skip */
function removeLinksPointingAt(dirs, targets, skip) {
  if (!targets.length) return;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (skip.has(p)) continue;
      const raw = linkTargetOf(p);
      if (!raw || !targets.some(t => raw === t || raw.startsWith(t + sep))) continue;
      skip.add(p);
      if (dryMode) { say('would remove', p); continue; }
      unlinkSync(p);
      say('removed', p);
    }
  }
}

function removeLegacyRulesLink() {
  const p = join(HOME, '.claude', 'rules', 'bank');
  let st; try { st = lstatSync(p); } catch { return; }
  if (!st.isSymbolicLink()) return;
  const raw = linkTargetOf(p);
  if (!raw) return;
  if (!ownedFrameworkLink(p) && !underDir(raw, join(BANK, 'rules', 'global'))) return;
  if (dryMode) return say('would remove', p);
  unlinkSync(p);
  say('removed', p);
}

/** @returns {string[]} the skills folders the old system linked learned skills into */
function learnedSkillDirs() {
  const checkouts = readGroups(BANK).flatMap(g => g.repos).flatMap(repo => [repo, ...(worktrees(repo) ?? []).map(w => w.path)]);
  return [...new Set([skillsHome(), ...checkouts.map(c => join(c, '.claude', 'skills'))])];
}

function removeLearnedSkillLinks() {
  const learned = join(BANK, 'skills');
  for (const dir of learnedSkillDirs()) {
    if (!existsSync(dir) || underDir(dir, learned)) continue;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name), raw = linkTargetOf(p);
      if (!raw || !underDir(dirname(raw), learned)) continue;
      if (dryMode) { say('would remove', p); continue; }
      unlinkSync(p);
      say('removed', p);
    }
  }
}

function claudeLinks() {
  section('Claude Code');
  /** @type {Map<string, string>} */
  const skills = new Map();
  let dupes = 0;
  for (const [n, d] of frameworkSkills()) {
    if (skills.has(n)) { dupes++; conflicts++; say('conflict', n, `${shortPath(/** @type {string} */ (skills.get(n)))} and ${shortPath(d)}: two framework skills share a name`); } else skills.set(n, d);
  }
  if (dupes) return null;
  removeLearnedSkillLinks();
  for (const [n, d] of skills) link(join(skillsHome(), n), d, true);
  const removedSkillLinks = removeStaleFrameworkLinks(skillsHome(), new Set(skills.keys()));
  removeStaleFrameworkLinks(join(HOME, '.claude', 'agents'), new Set());
  removeLegacyRulesLink();
  return { skills, agents: [], removedSkillLinks };
}

/** @param {Map<string, string>} skills */
function agySkillsStep(skills) {
  const gemini = join(HOME, '.gemini');
  if (!existsSync(gemini)) return;
  section('Antigravity');
  const dest = join(gemini, 'config', 'skills');
  for (const [name, dir] of skills) link(join(dest, name), dir, true);
  removeStaleFrameworkLinks(dest, new Set(skills.keys()));
}

/** @param {string[][]} list @param {string} [ok] */
function runClaude(list, ok) {
  for (const c of list) {
    if (dryMode) { say('would run', `claude ${c.join(' ')}`); continue; }
    const r = spawnSync('claude', c, { stdio: 'inherit' });
    if (r.error || r.status !== 0) { console.log(`bank setup: claude ${c.join(' ')} failed`); conflicts++; return false; }
    if (ok) say(ok, `claude ${c.join(' ')}`);
  }
  return true;
}

/** @param {string} cliJson */
function syncOpencodeCliJson(cliJson) {
  let st = null;
  try { st = lstatSync(cliJson); } catch {}
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) { conflicts++; say('conflict', cliJson); return; }
  let obj;
  try { obj = JSON.parse(readFileSync(cliJson, 'utf8')); } catch { conflicts++; say('conflict', cliJson); return; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || ('plugins' in obj && !Array.isArray(obj.plugins))) {
    conflicts++;
    say('conflict', cliJson);
    return;
  }
  const plugins = obj.plugins || [];
  if (plugins.includes(OPENCODE_SESSION_HANDLE_PLUGIN)) { say('ok', cliJson); return; }
  if (dryMode) { say('would update', cliJson); return; }
  obj.plugins = [...plugins, OPENCODE_SESSION_HANDLE_PLUGIN];
  try { writeFileSync(cliJson, JSON.stringify(obj, null, 2) + '\n'); say('updated', cliJson); }
  catch (e) { const err = /** @type {Error} */ (e); say('failed', cliJson); console.error('bank: opencode cli.json:', err.message); conflicts++; }
}

/** @param {string[]} removedSkillLinks */
function opencodeStep(removedSkillLinks) {
  const oc = join(HOME, '.config', 'opencode');
  if (!existsSync(oc)) return;
  section('OpenCode');
  link(join(oc, 'plugins', 'memory-bank.js'), join(ROOT, 'adapters', 'opencode', 'bank.js'));
  link(join(oc, 'bank-session-handle'), join(ROOT, 'adapters', 'opencode', 'session-handle'), true);
  syncOpencodeCliJson(join(oc, 'cli.json'));
  const removed = new Set();
  for (const [dir, links, nameOf] of [['agents', opencodeAgentLinks(), basename], ['commands', opencodeCommandLinks(), commandLinkName]] as [string, Map<string, string>, (target: string) => string][]) {
    for (const [name, target] of links) link(join(oc, dir, name), target);
    for (const p of removeStaleFrameworkLinks(join(oc, dir), new Set(links.keys()), nameOf)) removed.add(p);
  }
  removeLinksPointingAt([join(oc, 'commands'), join(oc, 'skills')], removedSkillLinks, removed);
}

function agyHooksStep() {
  const file = agyHooksFile(HOME);
  if (!existsSync(dirname(file))) return;
  section('agy');
  /** @type {Record<string, unknown>} */
  let hooks = {};
  try { if (existsSync(file)) hooks = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { const err = /** @type {Error} */ (e); say('conflict', file); console.error('bank: agy hooks:', err.message); conflicts++; return; }
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) { say('conflict', file); console.error('bank: agy hooks: not a JSON object'); conflicts++; return; }
  const spec = agyHookSpec();
  if (JSON.stringify(hooks[AGY_HOOK_KEY]) === JSON.stringify(spec)) { say('ok', file); return; }
  if (dryMode) { say('would update', file); return; }
  hooks[AGY_HOOK_KEY] = spec;
  try { writeFileSync(file, JSON.stringify(hooks, null, 2) + '\n'); say('updated', file); }
  catch (e) { const err = /** @type {Error} */ (e); say('failed', file); console.error('bank: agy hooks:', err.message); conflicts++; }
}

/** @param {string} [cfgDir] */
export const setupLockDir = (cfgDir = CFG) => join(cfgDir, 'setup-lock');

/** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
async function withSetupLock(fn) {
  const dir = setupLockDir();
  const waitMs = cfg('timeouts.setup_lock_wait_ms');
  const staleMs = cfg('timeouts.lock_stale_ms');
  const pollMs = cfg('timeouts.lock_poll_ms');
  const until = Date.now() + waitMs;
  while (!takeLock(dir, Date.now(), process.pid, staleMs)) {
    if (Date.now() > until) throw new Error(`bank setup: lock held by another writer (${lockPath(dir)})`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
  const token = lockToken(dir);
  try { return await fn(); } finally {
    releaseLock(dir, token);
    try { rmdirSync(dir); } catch {}
  }
}

async function runSetup() {
  bankSkeleton();
  configAndCliLinks();
  globalInstructionsStep();
  const claude = claudeLinks();
  if (!claude) return 1;
  const pstackCtx = {
    dry: dryMode,
    say,
    section,
    shortPath,
    link,
    unlinkStale,
    runClaude,
    addConflict: () => { conflicts++; },
  };
  pluginStep(pstackCtx);
  const pinnedVer = pstackPinStep(pstackCtx);
  if (pinnedVer) pstackStep(pstackCtx);
  pstackSheetsStep(pinnedVer, pstackCtx);
  opencodeStep(claude.removedSkillLinks);
  agyHooksStep();
  botsStep(pstackCtx);
  agySkillsStep(claude.skills);
  if (existsSync(BANK)) console.log();
  const bad = existsSync(BANK) ? check() : 0;
  return conflicts || bad ? 1 : 0;
}

/** @param {string[]} [args] */
export async function setup(args = []) {
  const extra = args.filter(a => a !== '--dry');
  if (extra.length) { console.error(usageError('setup', `bank: setup: unknown argument ${extra[0]}`)); return 2; }
  dryMode = args.includes('--dry');
  conflicts = 0;
  firstSection = true;
  if (dryMode) return runSetup();
  return withSetupLock(runSetup);
}
