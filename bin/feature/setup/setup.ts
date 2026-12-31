// Setup command: installs bank links, hooks, skills, plugins and pstack into the supported CLIs.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, dirname, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { styleText } from 'node:util';
import { bankDir, homeDir, cfgDir, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, underDir } from '../../infra/fs.ts';
import { gitMs, worktrees } from '../../infra/git.ts';
import { isRecord } from '../../infra/util.ts';
import { lockPath, lockToken, releaseLock, takeLock } from '../../infra/lock.ts';
import { AGY_AGENTS_GENERATED_LINE, agyAgentsDir, renderAgyAgent } from '../../entity/agy-agents.ts';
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

const useColor = () => Boolean(process.stdout.isTTY && !process.env.NO_COLOR && process.env.NODE_DISABLE_COLORS !== '1');
type ColorFormat = Parameters<typeof styleText>[0];

const color = (fmt: ColorFormat, txt: string) => (useColor() ? styleText(fmt, txt) : txt);

const FRAMEWORK_BIN_ENTRIES = ['bank.ts', 'bank.mjs'];

function isFrameworkRoot(raw: string) {
  return existsSync(join(raw, 'prompts', 'pstack', 'version')) || FRAMEWORK_BIN_ENTRIES.some(f => existsSync(join(raw, 'bin', f)));
}

function frameworkRootOf(absPath: string) {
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

function linkTargetOf(path: string) {
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink()) return '';
    return resolve(dirname(path), readlinkSync(path));
  } catch { return ''; }
}

function ownedFrameworkLink(path: string): boolean {
  const raw = linkTargetOf(path);
  if (!raw) return false;
  const root = frameworkRootOf(raw) || (isFrameworkRoot(raw) ? raw : '');
  return Boolean(root) && (realOrSelf(root) !== ROOT || !existsSync(raw));
}

function legacyFrameworkEntryLink(path: string, target: string) {
  const targetRoot = frameworkRootOf(target);
  const raw = linkTargetOf(path);
  if (!targetRoot || !raw) return false;
  const rawRoot = frameworkRootOf(raw);
  if (!rawRoot || realOrSelf(rawRoot) !== realOrSelf(targetRoot)) return false;
  if (resolve(raw) === resolve(target)) return false;
  return FRAMEWORK_BIN_ENTRIES.some(entry => resolve(raw) === join(rawRoot, 'bin', entry));
}

export const commandLinkName = (target: string) => `${basename(dirname(target))}.md`;

function staleFrameworkLink(path: string, nameOf: (target: string) => string = basename) {
  const raw = linkTargetOf(path);
  return Boolean(frameworkRootOf(raw)) && ownedFrameworkLink(path) && nameOf(raw) === basename(path);
}

function realBankPath(dir: string = bankDir()) {
  try { if (existsSync(dir)) return realpathSync(dir); } catch {}
  return '';
}

function replacePrefix(pathStr: string, prefix: string, replacement: string) {
  if (!pathStr || !prefix) return pathStr;
  if (pathStr === prefix) return replacement;
  const sepChar = pathStr.includes('\\') ? '\\' : '/';
  const prefixWithSep = prefix.endsWith(sepChar) ? prefix : prefix + sepChar;
  if (pathStr.startsWith(prefixWithSep)) return replacement + sepChar + pathStr.slice(prefixWithSep.length);
  return pathStr;
}

function shortPath(p: string) {
  if (!p || typeof p !== 'string') return p;
  const realBank = realBankPath();
  if (realBank) {
    const s = replacePrefix(p, realBank, '<bank>');
    if (s !== p) return s;
  }
  if (bankDir()) {
    const s = replacePrefix(p, bankDir(), '<bank>');
    if (s !== p) return s;
  }
  if (ROOT) {
    const s = replacePrefix(p, ROOT, '<repo>');
    if (s !== p) return s;
  }
  if (homeDir()) {
    const s = replacePrefix(p, homeDir(), '~');
    if (s !== p) return s;
  }
  return p;
}

const STATUS_COLORS: Record<string, ColorFormat> = {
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

const colorStatus = (st: string) => {
  const c = STATUS_COLORS[st];
  return c ? color(c, st) : st;
};

let firstSection = true;
const section = (title: string) => {
  if (!firstSection) console.log();
  firstSection = false;
  console.log(color(['bold', 'cyan'], `[${title}]`));
};

const say = (st: string, p: string, t: string = '') => {
  const badge = colorStatus(st);
  const shortP = shortPath(p);
  const shortTarget = t ? ' -> ' + shortPath(t) : '';
  console.log(`${badge} ${shortP}${shortTarget}`);
};

function link(path: string, target: string, isDir: boolean = false) {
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

function unlinkStale(path: string, target: string) {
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
  if (existsSync(bankDir())) say('ok', bankDir());
  else if (dryMode) say('would create', bankDir());
  else {
    mkdirSync(bankDir(), { recursive: true });
    spawnSync('git', ['init', '-q', bankDir()], { stdio: 'ignore', timeout: gitMs() });
    say('created', bankDir());
  }
}

function configAndCliLinks() {
  link(join(cfgDir(), 'framework'), ROOT, true);
  if (existsSync(bankDir())) link(join(cfgDir(), 'bank'), realpathSync(bankDir()), true);
  else say('would create', join(cfgDir(), 'bank'), bankDir());
  link(join(homeDir(), '.local', 'bin', 'bank'), join(ROOT, 'bin', 'bank.ts'));
  const lb = join(homeDir(), '.local', 'bin');
  if (!(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').includes(lb)) console.log('add to your shell profile: export PATH="$HOME/.local/bin:$PATH"');
}

function isDirectSymlink(dest: string, target: string) {
  try {
    const st = lstatSync(dest);
    if (!st.isSymbolicLink()) return false;
    const raw = resolve(dirname(dest), readlinkSync(dest));
    return realpathSync(dest) === realpathSync(target) &&
      realpathSync(dirname(raw)) === realpathSync(dirname(target)) &&
      basename(raw) === basename(target);
  } catch { return false; }
}

function linksTo(dest: string, target: string) {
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
  const bankFile = join(bankDir(), 'config', 'CLAUDE.md');
  const geminiMd = join(homeDir(), '.gemini', 'GEMINI.md');
  for (const dest of [join(homeDir(), '.claude', 'CLAUDE.md'), geminiMd]) {
    if (dest === geminiMd && !existsSync(join(homeDir(), '.gemini'))) { say('skipped', dest, '~/.gemini absent'); continue; }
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

function skillDirs(dir: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (d: string, depth: number) => {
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

export const opencodeAgentLinks = (): Map<string, string> => {
  const dir = join(ROOT, 'prompts', 'agents');
  return new Map(readdirSync(dir).filter(f => f.endsWith('.md')).map(f => [f, join(dir, f)]));
};

export const opencodeCommandLinks = (): Map<string, string> => new Map(frameworkSkills(FRAMEWORK_COMMANDS_DIR).map(([name, dir]) => [`${name}.md`, join(dir, 'SKILL.md')]));

export const skillsHome = (env: NodeJS.ProcessEnv = process.env, home: string = homeDir()) => {
  const d = cfg('paths.claude_config_dir', env);
  return d ? join(d, 'skills') : join(home, '.claude', 'skills');
};

function removeStaleFrameworkLinks(dir: string, live: Set<string>, nameOf: (target: string) => string = basename): string[] {
  const removed: string[] = [];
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

function removeLinksPointingAt(dirs: string[], targets: string[], skip: Set<string>) {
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
  const p = join(homeDir(), '.claude', 'rules', 'bank');
  let st: ReturnType<typeof lstatSync>; try { st = lstatSync(p); } catch { return; }
  if (!st.isSymbolicLink()) return;
  const raw = linkTargetOf(p);
  if (!raw) return;
  if (!ownedFrameworkLink(p) && !underDir(raw, join(bankDir(), 'rules', 'global'))) return;
  if (dryMode) return say('would remove', p);
  unlinkSync(p);
  say('removed', p);
}

function learnedSkillDirs(): string[] {
  const checkouts = readGroups(bankDir()).flatMap(g => g.repos).flatMap(repo => [repo, ...(worktrees(repo) ?? []).map(w => w.path)]);
  return [...new Set([skillsHome(), ...checkouts.map(c => join(c, '.claude', 'skills'))])];
}

function removeLearnedSkillLinks() {
  const learned = join(bankDir(), 'skills');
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
  const skills: Map<string, string> = new Map();
  let dupes = 0;
  for (const [n, d] of frameworkSkills()) {
    if (skills.has(n)) { dupes++; conflicts++; say('conflict', n, `${shortPath(skills.get(n) ?? '')} and ${shortPath(d)}: two framework skills share a name`); } else skills.set(n, d);
  }
  if (dupes) return null;
  removeLearnedSkillLinks();
  for (const [n, d] of skills) link(join(skillsHome(), n), d, true);
  const removedSkillLinks = removeStaleFrameworkLinks(skillsHome(), new Set(skills.keys()));
  removeStaleFrameworkLinks(join(homeDir(), '.claude', 'agents'), new Set());
  removeLegacyRulesLink();
  return { skills, agents: [], removedSkillLinks };
}

function agySkillsStep(skills: Map<string, string>) {
  const gemini = join(homeDir(), '.gemini');
  if (!existsSync(gemini)) return;
  section('Antigravity');
  const dest = join(gemini, 'config', 'skills');
  for (const [name, dir] of skills) link(join(dest, name), dir, true);
  removeStaleFrameworkLinks(dest, new Set(skills.keys()));
}

function syncGeneratedFile(dest: string, content: string, marker: string) {
  let st = null;
  try { st = lstatSync(dest); } catch {}
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) { conflicts++; return say('conflict', dest); }
    const current = readFileSync(dest, 'utf8');
    if (current === content) return say('ok', dest);
    if (!current.includes(marker)) { conflicts++; return say('conflict', dest); }
    if (dryMode) return say('would update', dest);
    writeFileSync(dest, content);
    return say('updated', dest);
  }
  if (dryMode) return say('would create', dest);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  say('created', dest);
}

function removeStaleGeneratedFiles(dir: string, live: Set<string>, marker: string) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (live.has(name)) continue;
    const p = join(dir, name);
    let st = null;
    try { st = lstatSync(p); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    let current = '';
    try { current = readFileSync(p, 'utf8'); } catch { continue; }
    if (!current.includes(marker)) continue;
    if (dryMode) { say('would remove', p); continue; }
    unlinkSync(p);
    say('removed', p);
  }
}

function agyAgentsStep() {
  if (!existsSync(join(homeDir(), '.gemini'))) return;
  const srcDir = join(ROOT, 'prompts', 'agents');
  const destDir = agyAgentsDir(homeDir());
  const files = readdirSync(srcDir).filter(f => f.endsWith('.md')).sort();
  for (const file of files) {
    const content = renderAgyAgent(file, readFileSync(join(srcDir, file), 'utf8'));
    syncGeneratedFile(join(destDir, file), content, AGY_AGENTS_GENERATED_LINE);
  }
  removeStaleGeneratedFiles(destDir, new Set(files), AGY_AGENTS_GENERATED_LINE);
}

function runClaude(list: string[][], ok?: string): boolean {
  for (const c of list) {
    if (dryMode) { say('would run', `claude ${c.join(' ')}`); continue; }
    const r = spawnSync('claude', c, { stdio: 'inherit' });
    if (r.error || r.status !== 0) { console.log(`bank setup: claude ${c.join(' ')} failed`); conflicts++; return false; }
    if (ok) say(ok, `claude ${c.join(' ')}`);
  }
  return true;
}

function syncOpencodeCliJson(cliJson: string) {
  let st = null;
  try { st = lstatSync(cliJson); } catch {}
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) { conflicts++; say('conflict', cliJson); return; }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(cliJson, 'utf8')); } catch { conflicts++; say('conflict', cliJson); return; }
  if (!isRecord(parsed) || ('plugins' in parsed && !Array.isArray(parsed.plugins))) {
    conflicts++;
    say('conflict', cliJson);
    return;
  }
  const obj = parsed;
  const plugins: unknown[] = Array.isArray(obj.plugins) ? obj.plugins : [];
  if (plugins.includes(OPENCODE_SESSION_HANDLE_PLUGIN)) { say('ok', cliJson); return; }
  if (dryMode) { say('would update', cliJson); return; }
  obj.plugins = [...plugins, OPENCODE_SESSION_HANDLE_PLUGIN];
  try { writeFileSync(cliJson, JSON.stringify(obj, null, 2) + '\n'); say('updated', cliJson); }
  catch (e) { const err = (e as Error); say('failed', cliJson); console.error('bank: opencode cli.json:', err.message); conflicts++; }
}

function opencodeStep(removedSkillLinks: string[]) {
  const oc = join(homeDir(), '.config', 'opencode');
  if (!existsSync(oc)) return;
  section('OpenCode');
  link(join(oc, 'plugins', 'memory-bank.js'), join(ROOT, 'adapters', 'opencode', 'bank.js'));
  link(join(oc, 'bank-session-handle'), join(ROOT, 'adapters', 'opencode', 'session-handle'), true);
  syncOpencodeCliJson(join(oc, 'cli.json'));
  const removed = new Set<string>();
  for (const [dir, links, nameOf] of [['agents', opencodeAgentLinks(), basename], ['commands', opencodeCommandLinks(), commandLinkName]] as [string, Map<string, string>, (target: string) => string][]) {
    for (const [name, target] of links) link(join(oc, dir, name), target);
    for (const p of removeStaleFrameworkLinks(join(oc, dir), new Set(links.keys()), nameOf)) removed.add(p);
  }
  removeLinksPointingAt([join(oc, 'commands'), join(oc, 'skills')], removedSkillLinks, removed);
}

function agyHooksStep() {
  const file = agyHooksFile(homeDir());
  if (!existsSync(dirname(file))) return;
  section('agy');
  let parsed: unknown = {};
  try { if (existsSync(file)) parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { const err = (e as Error); say('conflict', file); console.error('bank: agy hooks:', err.message); conflicts++; return; }
  if (!isRecord(parsed)) { say('conflict', file); console.error('bank: agy hooks: not a JSON object'); conflicts++; return; }
  const hooks = parsed;
  const spec = agyHookSpec();
  if (JSON.stringify(hooks[AGY_HOOK_KEY]) === JSON.stringify(spec)) { say('ok', file); return; }
  if (dryMode) { say('would update', file); return; }
  hooks[AGY_HOOK_KEY] = spec;
  try { writeFileSync(file, JSON.stringify(hooks, null, 2) + '\n'); say('updated', file); }
  catch (e) { const err = (e as Error); say('failed', file); console.error('bank: agy hooks:', err.message); conflicts++; }
}

export const setupLockDir = (dir: string = cfgDir()) => join(dir, 'setup-lock');

async function withSetupLock<T>(fn: () => Promise<T>): Promise<T> {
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
  agyAgentsStep();
  if (existsSync(bankDir())) console.log();
  const bad = existsSync(bankDir()) ? check() : 0;
  return conflicts || bad ? 1 : 0;
}

export async function setup(args: string[] = []): Promise<number> {
  const extra = args.filter(a => a !== '--dry');
  if (extra.length) { console.error(usageError('setup', `bank: setup: unknown argument ${extra[0]}`)); return 2; }
  dryMode = args.includes('--dry');
  conflicts = 0;
  firstSection = true;
  if (dryMode) return runSetup();
  return withSetupLock(runSetup);
}
