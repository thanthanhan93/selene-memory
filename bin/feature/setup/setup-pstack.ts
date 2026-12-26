// Setup pstack step: installs and pins pstack and renders per-CLI model override sheets.
import { cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readlinkSync, rmSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, dirname, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { HOME, ROOT } from '../../infra/roots.ts';
import { gitLongMs } from '../../infra/git.ts';
import { cfg } from '../../infra/config.ts';
import { isRecord } from '../../infra/util.ts';
import { orcaClaudeProfilesDir } from '../../entity/bot.ts';
import { parseModels, renderSheet, readPstackVersion, versionProblems, DISPATCH_REL, PSTACK_MODELS_REL, PSTACK_VERSION_REL, GENERATED_LINE } from '../../entity/pstack-models.ts';

export type SetupCtx = {
  dry: boolean;
  link: (dest: string, target: string, isDir?: boolean) => void;
  unlinkStale: (dest: string, target: string) => void;
  say: (st: string, p: string, t?: string) => void;
  section: (title: string) => void;
  addConflict: () => void;
  shortPath: (p: string) => string;
  runClaude: (cmds: string[][], verb?: string) => boolean;
};

export function pstackStep(ctx: SetupCtx) {
  ctx.link(join(HOME, '.agents', 'playbooks', 'bank.md'), join(ROOT, 'prompts', 'pstack', 'bank.md'));
  ctx.unlinkStale(join(HOME, '.agents', 'playbooks', 'orca.md'), join(ROOT, 'prompts', 'pstack', 'orca.md'));
}

const claudeConfigDir = () => cfg('paths.claude_config_dir') || join(HOME, '.claude');
const PSTACK_REPO = 'michael-denyer/pstack-claude';
const PSTACK_MKT = 'pstack-claude';
const PSTACK_CLAUDE_URL = `https://github.com/${PSTACK_REPO}.git`;
const isPstackOcPlugin = (x: unknown) => typeof x === 'string' && /^github:michael-denyer\/pstack-claude(?:$|#)/.test(x);
const isPinnedMarketplace = (mkt: unknown, ver: string) => {
  if (!isRecord(mkt) || !isRecord(mkt.source)) return false;
  return mkt.source.source === 'git' && mkt.source.url === PSTACK_CLAUDE_URL && mkt.source.ref === `v${ver}`;
};

function readJsonSafe(p: string): unknown {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function claudePstackEntry(claudeDir: string): Record<string, unknown> | null {
  const j = readJsonSafe(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const plugins = isRecord(j) && isRecord(j.plugins) ? j.plugins : null;
  const list = plugins ? plugins['pstack@pstack-claude'] : null;
  if (!Array.isArray(list)) return null;
  const found = list.find((x: unknown) => isRecord(x) && x.scope === 'user');
  return isRecord(found) ? found : null;
}

function claudePstackMarketplace(claudeDir: string): Record<string, unknown> | null {
  const j = readJsonSafe(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  if (!isRecord(j)) return null;
  const mkt = j[PSTACK_MKT];
  return isRecord(mkt) ? mkt : null;
}

function agyPstackVersion(geminiDir: string): string {
  for (const rel of ['.antigravity-plugin/plugin.json', 'plugin.json']) {
    const j = readJsonSafe(join(geminiDir, 'config', 'plugins', 'pstack', rel));
    const v = isRecord(j) ? j.version : undefined;
    if (v) return String(v).trim();
  }
  return '';
}

const checkScriptOf = (dir: string) => join(dir, 'skills', 'poteto-mode', 'scripts', 'check-playbooks.mjs');
const hasCheckPlaybooks = (dir: string) => Boolean(dir) && existsSync(checkScriptOf(dir));
const EXCLUDED_PLUGIN_STATE = new Set(['.in_use', '.git']);

function mktMatchesVer(mktRoot: string, mktPlugin: string, ver: string): boolean {
  try { if (readFileSync(join(mktRoot, 'VERSION'), 'utf8').trim() === ver) return true; } catch {}
  for (const rel of ['.antigravity-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    const j = readJsonSafe(join(mktPlugin, rel));
    const version = isRecord(j) ? j.version : undefined;
    if (String(version || '').trim() === ver) return true;
  }
  return false;
}

function findCheckPlaybooks(claudeDir: string, geminiDir: string, ver: string): string {
  const inst = claudePstackEntry(claudeDir);
  const installPath = typeof inst?.installPath === 'string' ? inst.installPath : '';
  if (inst?.version === ver && installPath && hasCheckPlaybooks(installPath)) {
    return checkScriptOf(installPath);
  }
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (hasCheckPlaybooks(cached)) return checkScriptOf(cached);
  const agyDir = join(geminiDir, 'config', 'plugins', 'pstack');
  if (agyPstackVersion(geminiDir) === ver && hasCheckPlaybooks(agyDir)) return checkScriptOf(agyDir);
  return '';
}

function localPinnedPstackDir(claudeDir: string, ver: string): string {
  const inst = claudePstackEntry(claudeDir);
  const mkt = claudePstackMarketplace(claudeDir);
  const installPath = typeof inst?.installPath === 'string' ? inst.installPath : '';
  if (!inst || inst.version !== ver || !installPath || !existsSync(installPath)) return '';
  if (mkt && !isPinnedMarketplace(mkt, ver)) return '';
  const mktRoot = join(claudeDir, 'plugins', 'marketplaces', 'pstack-claude');
  const mktPlugin = join(mktRoot, 'plugins', 'pstack');
  if (hasCheckPlaybooks(mktPlugin) && mktMatchesVer(mktRoot, mktPlugin, ver)) return mktPlugin;
  if (hasCheckPlaybooks(installPath)) return installPath;
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (hasCheckPlaybooks(cached)) return cached;
  return '';
}

function preflightPstackSource(claudeDir: string, ver: string, ctx: SetupCtx): { pluginDir: string; tmpClone: string; clean: boolean } | null {
  const local = localPinnedPstackDir(claudeDir, ver);
  if (local) return { pluginDir: local, tmpClone: '', clean: false };
  const tmpClone = mkdtempSync(join(tmpdir(), 'pstack-'));
  const cl = spawnSync('git', ['clone', '--quiet', '--depth', '1', '--branch', `v${ver}`, PSTACK_CLAUDE_URL, tmpClone], { encoding: 'utf8', timeout: gitLongMs() });
  const pluginDir = join(tmpClone, 'plugins', 'pstack');
  if (cl.error || cl.status !== 0 || !hasCheckPlaybooks(pluginDir)) {
    try { rmSync(tmpClone, { recursive: true, force: true }); } catch {}
    console.log(`bank setup: pstack v${ver} clone failed`);
    ctx.say('failed', 'check-playbooks.mjs');
    ctx.addConflict();
    return null;
  }
  return { pluginDir, tmpClone, clean: true };
}

function runCheckPlaybooks(scriptPath: string, ctx: SetupCtx): boolean {
  const pstackDir = join(ROOT, 'prompts', 'pstack');
  if (ctx.dry) { ctx.say('would run', `node ${ctx.shortPath(scriptPath || 'check-playbooks.mjs')} ${ctx.shortPath(pstackDir)}`); return true; }
  if (!scriptPath || !existsSync(scriptPath)) {
    ctx.say('failed', 'check-playbooks.mjs');
    ctx.addConflict();
    return false;
  }
  let stage = '';
  try {
    stage = mkdtempSync(join(tmpdir(), 'pstack-check-'));
    const pbDir = join(stage, '.agents', 'playbooks');
    mkdirSync(pbDir, { recursive: true });
    const files = readdirSync(pstackDir).filter(n => n.endsWith('.md') && n !== 'models.md');
    if (!files.length) {
      ctx.say('failed', 'check-playbooks.mjs');
      ctx.addConflict();
      return false;
    }
    for (const f of files) {
      writeFileSync(join(pbDir, f), readFileSync(join(pstackDir, f), 'utf8'));
    }
    const r = spawnSync(process.execPath, [scriptPath, stage], {
      encoding: 'utf8',
      env: { ...process.env, HOME: stage, USERPROFILE: stage },
    });
    if (r.error || r.status !== 0) {
      const msg = [r.error?.message, r.stdout, r.stderr].map(s => (s || '').trim()).filter(Boolean).join('\n');
      if (msg) console.log(msg);
      ctx.say('failed', 'check-playbooks.mjs');
      ctx.addConflict();
      return false;
    }
    ctx.say('ok', 'check-playbooks.mjs');
    return true;
  } finally {
    if (stage) try { rmSync(stage, { recursive: true, force: true }); } catch {}
  }
}

function pstackClaudeStep(claudeDir: string, ver: string, ctx: SetupCtx): boolean {
  const inst = claudePstackEntry(claudeDir);
  const mkt = claudePstackMarketplace(claudeDir);
  const installPath = typeof inst?.installPath === 'string' ? inst.installPath : '';
  if (inst?.version === ver && installPath && existsSync(installPath) && (!mkt || isPinnedMarketplace(mkt, ver))) {
    ctx.say('ok', `plugin pstack@${ver}`);
    return true;
  }
  const pinnedSource = `${PSTACK_CLAUDE_URL}#v${ver}`;
  const mktList = spawnSync('claude', ['plugin', 'marketplace', 'list'], { encoding: 'utf8' });
  if ((mktList.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    console.log('claude not found; run:');
    if (mkt && !isPinnedMarketplace(mkt, ver)) console.log(`  claude plugin marketplace remove ${PSTACK_MKT}`);
    console.log(`  claude plugin marketplace add ${pinnedSource}`);
    console.log('  claude plugin install pstack@pstack-claude -s user');
    return true;
  }
  if (mktList.error || mktList.status !== 0) {
    console.log('bank setup: claude plugin marketplace list failed');
    ctx.addConflict();
    return false;
  }
  const hasMkt = !!mkt || /\bpstack-claude\b/.test(mktList.stdout || '');
  const cmds: string[][] = [];
  if (mkt && isPinnedMarketplace(mkt, ver)) {
    if (inst) cmds.push(['plugin', 'marketplace', 'update', PSTACK_MKT], ['plugin', 'update', 'pstack@pstack-claude', '-s', 'user']);
    else cmds.push(['plugin', 'install', 'pstack@pstack-claude', '-s', 'user']);
  } else {
    if (hasMkt) cmds.push(['plugin', 'marketplace', 'remove', PSTACK_MKT]);
    cmds.push(['plugin', 'marketplace', 'add', pinnedSource], ['plugin', 'install', 'pstack@pstack-claude', '-s', 'user']);
  }
  return ctx.runClaude(cmds, inst ? 'updated' : 'installed');
}

function findAgyPstackSource(claudeDir: string, ver: string): string {
  const mktRoot = join(claudeDir, 'plugins', 'marketplaces', 'pstack-claude');
  const mktPlugin = join(mktRoot, 'plugins', 'pstack');
  if (existsSync(mktPlugin) && mktMatchesVer(mktRoot, mktPlugin, ver)) return mktPlugin;
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (existsSync(cached)) return cached;
  return '';
}

function stageCleanPluginDir(srcDir: string): { stageRoot: string; dest: string } {
  const stageRoot = mkdtempSync(join(tmpdir(), 'pstack-agy-'));
  const dest = join(stageRoot, 'pstack');
  cpSync(srcDir, dest, {
    recursive: true,
    filter: p => !EXCLUDED_PLUGIN_STATE.has(basename(p)),
  });
  return { stageRoot, dest };
}

function pstackAgyStep(claudeDir: string, geminiDir: string, ver: string, srcDir: string, isCleanClone: boolean, ctx: SetupCtx): boolean {
  if (!existsSync(geminiDir)) return true;
  if (agyPstackVersion(geminiDir) === ver) { ctx.say('ok', `agy plugin pstack@${ver}`); return true; }
  const list = spawnSync('agy', ['plugin', 'list', '--json'], { encoding: 'utf8' });
  if ((list.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') { console.log('agy not found; run: agy plugin install <pstack-dir>'); return true; }
  if (list.error || list.status !== 0) {
    console.log('bank setup: agy plugin list failed');
    ctx.addConflict();
    return false;
  }
  let listed: unknown[] | null = null;
  try {
    const j: unknown = JSON.parse(list.stdout || '');
    if (Array.isArray(j)) listed = j;
  } catch {}
  if (!listed) {
    console.log('bank setup: agy plugin list failed: invalid JSON');
    ctx.addConflict();
    return false;
  }
  const existing = listed.find((p: unknown) => isRecord(p) && (p.name === 'pstack' || p.id === 'pstack'));
  if (isRecord(existing) && existing.version === ver) { ctx.say('ok', `agy plugin pstack@${ver}`); return true; }

  const rawSrc = srcDir || findAgyPstackSource(claudeDir, ver);
  if (ctx.dry) {
    if (existing) ctx.say('would run', 'agy plugin uninstall pstack');
    ctx.say('would run', `agy plugin install ${rawSrc ? ctx.shortPath(rawSrc) : `pstack@${ver}`}`);
    return true;
  }

  let tmpClone = '';
  let stageRoot = '';
  let installSrc = rawSrc;
  try {
    if (!installSrc || !existsSync(installSrc)) {
      tmpClone = mkdtempSync(join(tmpdir(), 'pstack-'));
      const cl = spawnSync('git', ['clone', '--quiet', '--depth', '1', '--branch', `v${ver}`, PSTACK_CLAUDE_URL, tmpClone], { encoding: 'utf8', timeout: gitLongMs() });
      if (cl.error || cl.status !== 0 || !existsSync(join(tmpClone, 'plugins', 'pstack'))) {
        console.log(`bank setup: pstack v${ver} clone failed for agy`);
        ctx.addConflict();
        return false;
      }
      installSrc = join(tmpClone, 'plugins', 'pstack');
    } else if (!isCleanClone) {
      const staged = stageCleanPluginDir(installSrc);
      stageRoot = staged.stageRoot;
      installSrc = staged.dest;
    }
    if (existing) {
      const un = spawnSync('agy', ['plugin', 'uninstall', 'pstack'], { stdio: 'inherit' });
      if (un.error || un.status !== 0) {
        console.log('bank setup: agy plugin uninstall pstack failed');
        ctx.addConflict();
        return false;
      }
    }
    const r = spawnSync('agy', ['plugin', 'install', installSrc], { stdio: 'inherit' });
    if (r.error || r.status !== 0) {
      console.log(`bank setup: agy plugin install ${ver} failed`);
      ctx.addConflict();
      return false;
    }
    ctx.say('installed', `agy plugin pstack@${ver}`);
    return true;
  } finally {
    if (stageRoot) try { rmSync(stageRoot, { recursive: true, force: true }); } catch {}
    if (tmpClone) try { rmSync(tmpClone, { recursive: true, force: true }); } catch {}
  }
}

export function pstackPinStep(ctx: SetupCtx): string {
  ctx.section('pstack');
  const probs = versionProblems(ROOT);
  const ver = probs.length ? '' : readPstackVersion(ROOT);
  if (!ver) {
    ctx.addConflict();
    if (probs.length) console.log(probs.join('\n'));
    ctx.say('failed', PSTACK_VERSION_REL);
    return '';
  }
  const claudeDir = claudeConfigDir(), geminiDir = join(HOME, '.gemini');
  if (ctx.dry) {
    runCheckPlaybooks(findCheckPlaybooks(claudeDir, geminiDir, ver), ctx);
    pstackClaudeStep(claudeDir, ver, ctx);
    pstackAgyStep(claudeDir, geminiDir, ver, findAgyPstackSource(claudeDir, ver), false, ctx);
    return ver;
  }
  const preflight = preflightPstackSource(claudeDir, ver, ctx);
  if (!preflight) return '';
  try {
    if (!runCheckPlaybooks(checkScriptOf(preflight.pluginDir), ctx)) return '';
    pstackClaudeStep(claudeDir, ver, ctx);
    pstackAgyStep(claudeDir, geminiDir, ver, preflight.pluginDir, preflight.clean, ctx);
    return ver;
  } finally {
    if (preflight.tmpClone) try { rmSync(preflight.tmpClone, { recursive: true, force: true }); } catch {}
  }
}

function syncSheet(dest: string, content: string, ctx: SetupCtx) {
  let st = null;
  try { st = lstatSync(dest); } catch {}
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) { ctx.addConflict(); return ctx.say('conflict', dest); }
    const current = readFileSync(dest, 'utf8');
    if (current === content) return ctx.say('ok', dest);
    if (!current.includes(GENERATED_LINE)) { ctx.addConflict(); return ctx.say('conflict', dest); }
    if (ctx.dry) return ctx.say('would update', dest);
    writeFileSync(dest, content);
    return ctx.say('updated', dest);
  }
  if (ctx.dry) return ctx.say('would create', dest);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  ctx.say('created', dest);
}

function syncOpencodeJson(ocJson: string, sheetPath: string, pstackRef: string, ctx: SetupCtx) {
  let st = null;
  try { st = lstatSync(ocJson); } catch {}
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) { ctx.addConflict(); return ctx.say('conflict', ocJson); }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(ocJson, 'utf8')); } catch { ctx.addConflict(); return ctx.say('conflict', ocJson); }
  if (!isRecord(parsed) ||
      ('instructions' in parsed && !Array.isArray(parsed.instructions)) ||
      ('plugins' in parsed && !Array.isArray(parsed.plugins))) {
    ctx.addConflict();
    return ctx.say('conflict', ocJson);
  }
  const obj = parsed;
  let changed = false;
  const list: unknown[] = Array.isArray(obj.instructions) ? obj.instructions : [];
  if (!list.includes(sheetPath)) {
    obj.instructions = [...list, sheetPath];
    changed = true;
  }
  if (pstackRef) {
    const plugins: unknown[] = Array.isArray(obj.plugins) ? obj.plugins : [];
    if (!plugins.includes(pstackRef)) {
      const replaced = plugins.some(isPstackOcPlugin);
      const next: unknown[] = [];
      let put = false;
      for (const entry of plugins) {
        if (isPstackOcPlugin(entry)) {
          if (!put) { next.push(pstackRef); put = true; }
        } else next.push(entry);
      }
      if (!replaced) next.push(pstackRef);
      obj.plugins = next;
      changed = true;
    }
  }
  if (!changed) return ctx.say('ok', ocJson);
  if (ctx.dry) return ctx.say('would update', ocJson);
  writeFileSync(ocJson, JSON.stringify(obj, null, 2) + '\n');
  ctx.say('updated', ocJson);
}

const opencodeDir = () => join(HOME, '.config', 'opencode');
export const opencodeSheet = () => join(opencodeDir(), 'pstack-models.md');
export const opencodeJson = () => join(opencodeDir(), 'opencode.json');
export const PSTACK_RULES_LINK_TARGET = '../pstack-models.md';
export const claudeRulesSheet = () => join(claudeConfigDir(), 'rules', 'pstack-models.md');
export const ORCA_PROFILE_SHEET_TARGET = join(HOME, '.claude', 'pstack-models.md');
export { orcaClaudeProfilesDir };

export function orcaClaudeProfileHomes(): string[] {
  const root = orcaClaudeProfilesDir();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && statSync(join(root, e.name, 'home'), { throwIfNoEntry: false })?.isDirectory())
    .map(e => join(root, e.name, 'home')).sort();
}

function claudeSheetPaths(): string[] {
  const configDir = claudeConfigDir();
  const rel = relative(resolve(orcaClaudeProfilesDir()), resolve(configDir));
  const inProfile = !rel.startsWith('..') && rel.split(sep).length === 2 && rel.endsWith(`${sep}home`);
  return inProfile ? [ORCA_PROFILE_SHEET_TARGET] : [join(configDir, 'pstack-models.md')];
}

export function pstackSheets(): Array<{ path: string; content: string }> {
  const parsed = parseModels(readFileSync(join(ROOT, PSTACK_MODELS_REL), 'utf8'), readFileSync(join(ROOT, DISPATCH_REL), 'utf8'));
  const sheets = claudeSheetPaths().map(path => ({ path, content: renderSheet(parsed, 'claude') }));
  if (existsSync(opencodeDir())) sheets.push({ path: opencodeSheet(), content: renderSheet(parsed, 'opencode') });
  const geminiDir = join(HOME, '.gemini');
  if (existsSync(geminiDir)) sheets.push({ path: join(geminiDir, 'config', 'pstack-models.md'), content: renderSheet(parsed, 'agy') });
  return sheets;
}

function syncClaudeRulesLink(ctx: SetupCtx) {
  const dest = claudeRulesSheet(), target = PSTACK_RULES_LINK_TARGET;
  let st = null;
  try { st = lstatSync(dest); } catch {}
  if (st) {
    let raw = '';
    if (st.isSymbolicLink()) try { raw = readlinkSync(dest); } catch {}
    if (raw === target) return ctx.say('ok', dest, target);
    ctx.addConflict();
    return ctx.say('conflict', dest, target);
  }
  if (ctx.dry) return ctx.say('would create', dest, target);
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(target, dest);
  ctx.say('created', dest, target);
}

function syncOrcaProfileSheet(home: string, ctx: SetupCtx) {
  const dest = join(home, 'pstack-models.md'), target = ORCA_PROFILE_SHEET_TARGET;
  if (!existsSync(target) && !claudeSheetPaths().some(p => resolve(p) === resolve(target))) {
    return ctx.say('skipped', dest, target);
  }
  let st = null;
  try { st = lstatSync(dest); } catch {}
  if (st?.isSymbolicLink()) {
    let raw = '';
    try { raw = readlinkSync(dest); } catch {}
    if (raw === target) return ctx.say('ok', dest, target);
  } else if (st?.isFile()) {
    let generated = false;
    try { generated = readFileSync(dest, 'utf8').includes(GENERATED_LINE); } catch {}
    if (generated) {
      if (ctx.dry) return ctx.say('would relink', dest, target);
      unlinkSync(dest); symlinkSync(target, dest);
      return ctx.say('relinked', dest, target);
    }
  } else if (!st) {
    if (ctx.dry) return ctx.say('would create', dest, target);
    symlinkSync(target, dest);
    return ctx.say('created', dest, target);
  }
  ctx.addConflict();
  ctx.say('conflict', dest, target);
}

const PSTACK_REF_RE = /("pstack-claude"\s*:\s*\{[\s\S]*?"source"\s*:\s*\{[\s\S]*?"ref"\s*:\s*")((?:[^"\\]|\\.)*)(")/g;

function patchPstackRef(text: string, desired: string): { state: 'missing' } | { state: 'conflict' } | { state: 'same' } | { state: 'patched'; text: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { state: 'conflict' }; }
  if (!isRecord(parsed)) return { state: 'conflict' };
  const extra = parsed.extraKnownMarketplaces;
  if (extra === undefined) return { state: 'missing' };
  if (!isRecord(extra)) return { state: 'missing' };
  const entry = extra['pstack-claude'];
  if (entry === undefined) return { state: 'missing' };
  const source = isRecord(entry) ? entry.source : null;
  if (!isRecord(source) || typeof source.ref !== 'string') return { state: 'conflict' };
  if (source.ref === desired) return { state: 'same' };
  const [m, ...rest] = text.matchAll(PSTACK_REF_RE);
  if (!m || rest.length || m.index === undefined) return { state: 'conflict' };
  const next = text.slice(0, m.index) + m[1] + desired + m[3] + text.slice(m.index + m[0].length);
  let nextObj: unknown;
  try { nextObj = JSON.parse(next); } catch { return { state: 'conflict' }; }
  const entryObj = isRecord(entry) ? entry : {};
  const expected = { ...parsed, extraKnownMarketplaces: { ...extra, 'pstack-claude': { ...entryObj, source: { ...source, ref: desired } } } };
  if (!isDeepStrictEqual(expected, nextObj)) return { state: 'conflict' };
  return { state: 'patched', text: next };
}

function syncOrcaProfileSettings(filePath: string, ver: string, ctx: SetupCtx) {
  let st = null;
  try { st = lstatSync(filePath); } catch {}
  if (!st) return;
  if (!st.isFile()) { ctx.addConflict(); return ctx.say('conflict', filePath); }
  let text = '';
  try { text = readFileSync(filePath, 'utf8'); } catch { ctx.addConflict(); return ctx.say('conflict', filePath); }
  const patch = patchPstackRef(text, `v${ver}`);
  if (patch.state === 'missing') return;
  if (patch.state === 'conflict') { ctx.addConflict(); return ctx.say('conflict', filePath); }
  if (patch.state === 'same') return ctx.say('ok', filePath);
  if (ctx.dry) return ctx.say('would update', filePath);
  writeFileSync(filePath, patch.text);
  ctx.say('updated', filePath);
}

export function pstackSheetsStep(pinnedVer: string, ctx: SetupCtx) {
  for (const { path, content } of pstackSheets()) syncSheet(path, content, ctx);
  syncClaudeRulesLink(ctx);
  for (const home of orcaClaudeProfileHomes()) {
    syncOrcaProfileSheet(home, ctx);
    if (pinnedVer && (ctx.dry || isPinnedMarketplace(claudePstackMarketplace(home), pinnedVer))) syncOrcaProfileSettings(join(home, 'settings.json'), pinnedVer, ctx);
  }
  if (existsSync(opencodeDir())) syncOpencodeJson(opencodeJson(), opencodeSheet(), pinnedVer ? `github:${PSTACK_REPO}#v${pinnedVer}` : '', ctx);
}
