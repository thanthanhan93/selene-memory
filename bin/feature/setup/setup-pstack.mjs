import { cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readlinkSync, rmSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, dirname, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { HOME, ROOT } from '../../infra/roots.mjs';
import { gitLongMs } from '../../infra/git.mjs';
import { cfg } from '../../infra/config.mjs';
import { orcaUserDataPath } from '../../entity/bot.mjs';
import { parseModels, renderSheet, readPstackVersion, versionProblems, DISPATCH_REL, PSTACK_MODELS_REL, PSTACK_VERSION_REL, GENERATED_LINE } from '../../entity/pstack-models.mjs';

/**
 * @typedef {{
 *   dry: boolean,
 *   link: (dest: string, target: string) => void,
 *   unlinkStale: (dest: string, target: string) => void,
 *   say: (st: string, p: string, t?: string) => void,
 *   section: (title: string) => void,
 *   addConflict: () => void,
 *   shortPath: (p: string) => string,
 *   runClaude: (cmds: string[][], verb?: string) => boolean,
 * }} SetupCtx
 */

/** @param {SetupCtx} ctx */
export function pstackStep(ctx) {
  ctx.link(join(HOME, '.agents', 'playbooks', 'bank.md'), join(ROOT, 'prompts', 'pstack', 'bank.md'));
  ctx.unlinkStale(join(HOME, '.agents', 'playbooks', 'orca.md'), join(ROOT, 'prompts', 'pstack', 'orca.md'));
}

const claudeConfigDir = () => cfg('paths.claude_config_dir') || join(HOME, '.claude');
const PSTACK_REPO = 'michael-denyer/pstack-claude';
const PSTACK_MKT = 'pstack-claude';
const PSTACK_CLAUDE_URL = `https://github.com/${PSTACK_REPO}.git`;
/** @param {unknown} x */
const isPstackOcPlugin = x => typeof x === 'string' && /^github:michael-denyer\/pstack-claude(?:$|#)/.test(x);
/** @param {any} mkt @param {string} ver */
const isPinnedMarketplace = (mkt, ver) =>
  mkt?.source?.source === 'git' && mkt?.source?.url === PSTACK_CLAUDE_URL && mkt?.source?.ref === `v${ver}`;

/** @param {string} p */
function readJsonSafe(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/** @param {string} claudeDir */
function claudePstackEntry(claudeDir) {
  const j = readJsonSafe(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const list = j?.plugins?.['pstack@pstack-claude'];
  return Array.isArray(list) ? list.find(x => x?.scope === 'user') || null : null;
}

/** @param {string} claudeDir */
function claudePstackMarketplace(claudeDir) {
  const j = readJsonSafe(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  return j?.[PSTACK_MKT] || null;
}

/** @param {string} geminiDir */
function agyPstackVersion(geminiDir) {
  for (const rel of ['.antigravity-plugin/plugin.json', 'plugin.json']) {
    const v = readJsonSafe(join(geminiDir, 'config', 'plugins', 'pstack', rel))?.version;
    if (v) return String(v).trim();
  }
  return '';
}

/** @param {string} dir */
const checkScriptOf = dir => join(dir, 'skills', 'poteto-mode', 'scripts', 'check-playbooks.mjs');
/** @param {string} dir */
const hasCheckPlaybooks = dir => Boolean(dir) && existsSync(checkScriptOf(dir));
const EXCLUDED_PLUGIN_STATE = new Set(['.in_use', '.git']);

/** @param {string} mktRoot @param {string} mktPlugin @param {string} ver */
function mktMatchesVer(mktRoot, mktPlugin, ver) {
  try { if (readFileSync(join(mktRoot, 'VERSION'), 'utf8').trim() === ver) return true; } catch {}
  for (const rel of ['.antigravity-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    if (String(readJsonSafe(join(mktPlugin, rel))?.version || '').trim() === ver) return true;
  }
  return false;
}

/** @param {string} claudeDir @param {string} geminiDir @param {string} ver */
function findCheckPlaybooks(claudeDir, geminiDir, ver) {
  const inst = claudePstackEntry(claudeDir);
  if (inst?.version === ver && inst.installPath && hasCheckPlaybooks(inst.installPath)) {
    return checkScriptOf(inst.installPath);
  }
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (hasCheckPlaybooks(cached)) return checkScriptOf(cached);
  const agyDir = join(geminiDir, 'config', 'plugins', 'pstack');
  if (agyPstackVersion(geminiDir) === ver && hasCheckPlaybooks(agyDir)) return checkScriptOf(agyDir);
  return '';
}

/** @param {string} claudeDir @param {string} ver */
function localPinnedPstackDir(claudeDir, ver) {
  const inst = claudePstackEntry(claudeDir);
  const mkt = claudePstackMarketplace(claudeDir);
  if (!inst || inst.version !== ver || !inst.installPath || !existsSync(inst.installPath)) return '';
  if (mkt && !isPinnedMarketplace(mkt, ver)) return '';
  const mktRoot = join(claudeDir, 'plugins', 'marketplaces', 'pstack-claude');
  const mktPlugin = join(mktRoot, 'plugins', 'pstack');
  if (hasCheckPlaybooks(mktPlugin) && mktMatchesVer(mktRoot, mktPlugin, ver)) return mktPlugin;
  if (hasCheckPlaybooks(inst.installPath)) return inst.installPath;
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (hasCheckPlaybooks(cached)) return cached;
  return '';
}

/** @param {string} claudeDir @param {string} ver @param {SetupCtx} ctx */
function preflightPstackSource(claudeDir, ver, ctx) {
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

/** @param {string} scriptPath @param {SetupCtx} ctx */
function runCheckPlaybooks(scriptPath, ctx) {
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

/** @param {string} claudeDir @param {string} ver @param {SetupCtx} ctx */
function pstackClaudeStep(claudeDir, ver, ctx) {
  const inst = claudePstackEntry(claudeDir);
  const mkt = claudePstackMarketplace(claudeDir);
  if (inst?.version === ver && inst.installPath && existsSync(inst.installPath) && (!mkt || isPinnedMarketplace(mkt, ver))) {
    ctx.say('ok', `plugin pstack@${ver}`);
    return true;
  }
  const pinnedSource = `${PSTACK_CLAUDE_URL}#v${ver}`;
  const mktList = spawnSync('claude', ['plugin', 'marketplace', 'list'], { encoding: 'utf8' });
  if (/** @type {NodeJS.ErrnoException | undefined} */ (mktList.error)?.code === 'ENOENT') {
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
  const cmds = [];
  if (mkt && isPinnedMarketplace(mkt, ver)) {
    if (inst) cmds.push(['plugin', 'marketplace', 'update', PSTACK_MKT], ['plugin', 'update', 'pstack@pstack-claude', '-s', 'user']);
    else cmds.push(['plugin', 'install', 'pstack@pstack-claude', '-s', 'user']);
  } else {
    if (hasMkt) cmds.push(['plugin', 'marketplace', 'remove', PSTACK_MKT]);
    cmds.push(['plugin', 'marketplace', 'add', pinnedSource], ['plugin', 'install', 'pstack@pstack-claude', '-s', 'user']);
  }
  return ctx.runClaude(cmds, inst ? 'updated' : 'installed');
}

/** @param {string} claudeDir @param {string} ver */
function findAgyPstackSource(claudeDir, ver) {
  const mktRoot = join(claudeDir, 'plugins', 'marketplaces', 'pstack-claude');
  const mktPlugin = join(mktRoot, 'plugins', 'pstack');
  if (existsSync(mktPlugin) && mktMatchesVer(mktRoot, mktPlugin, ver)) return mktPlugin;
  const cached = join(claudeDir, 'plugins', 'cache', 'pstack-claude', 'pstack', ver);
  if (existsSync(cached)) return cached;
  return '';
}

/** @param {string} srcDir */
function stageCleanPluginDir(srcDir) {
  const stageRoot = mkdtempSync(join(tmpdir(), 'pstack-agy-'));
  const dest = join(stageRoot, 'pstack');
  cpSync(srcDir, dest, {
    recursive: true,
    filter: p => !EXCLUDED_PLUGIN_STATE.has(basename(p)),
  });
  return { stageRoot, dest };
}

/**
 * @param {string} claudeDir
 * @param {string} geminiDir
 * @param {string} ver
 * @param {string} srcDir
 * @param {boolean} isCleanClone
 * @param {SetupCtx} ctx
 */
function pstackAgyStep(claudeDir, geminiDir, ver, srcDir, isCleanClone, ctx) {
  if (!existsSync(geminiDir)) return true;
  if (agyPstackVersion(geminiDir) === ver) { ctx.say('ok', `agy plugin pstack@${ver}`); return true; }
  const list = spawnSync('agy', ['plugin', 'list', '--json'], { encoding: 'utf8' });
  if (/** @type {NodeJS.ErrnoException | undefined} */ (list.error)?.code === 'ENOENT') { console.log('agy not found; run: agy plugin install <pstack-dir>'); return true; }
  if (list.error || list.status !== 0) {
    console.log('bank setup: agy plugin list failed');
    ctx.addConflict();
    return false;
  }
  let listed = null;
  try {
    const j = JSON.parse(list.stdout || '');
    if (Array.isArray(j)) listed = j;
  } catch {}
  if (!listed) {
    console.log('bank setup: agy plugin list failed: invalid JSON');
    ctx.addConflict();
    return false;
  }
  const existing = listed.find(p => p?.name === 'pstack' || p?.id === 'pstack');
  if (existing?.version === ver) { ctx.say('ok', `agy plugin pstack@${ver}`); return true; }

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

/** @param {SetupCtx} ctx */
export function pstackPinStep(ctx) {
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

/** @param {string} dest @param {string} content @param {SetupCtx} ctx */
function syncSheet(dest, content, ctx) {
  let st = null;
  try { st = lstatSync(dest); } catch {}
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) { ctx.addConflict(); return ctx.say('conflict', dest); }
    if (readFileSync(dest, 'utf8') === content) return ctx.say('ok', dest);
    if (ctx.dry) return ctx.say('would update', dest);
    writeFileSync(dest, content);
    return ctx.say('updated', dest);
  }
  if (ctx.dry) return ctx.say('would create', dest);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  ctx.say('created', dest);
}

/** @param {string} ocJson @param {string} sheetPath @param {string} pstackRef @param {SetupCtx} ctx */
function syncOpencodeJson(ocJson, sheetPath, pstackRef, ctx) {
  let st = null;
  try { st = lstatSync(ocJson); } catch {}
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) { ctx.addConflict(); return ctx.say('conflict', ocJson); }
  let obj;
  try { obj = JSON.parse(readFileSync(ocJson, 'utf8')); } catch { ctx.addConflict(); return ctx.say('conflict', ocJson); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      ('instructions' in obj && !Array.isArray(obj.instructions)) ||
      ('plugins' in obj && !Array.isArray(obj.plugins))) {
    ctx.addConflict();
    return ctx.say('conflict', ocJson);
  }
  let changed = false;
  const list = obj.instructions || [];
  if (!list.includes(sheetPath)) {
    obj.instructions = [...list, sheetPath];
    changed = true;
  }
  if (pstackRef) {
    const plugins = obj.plugins || [];
    if (!plugins.includes(pstackRef)) {
      const replaced = plugins.some(isPstackOcPlugin);
      const next = [];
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
export const orcaClaudeProfilesDir = () => {
  const data = orcaUserDataPath();
  const profiles = data ? join(data, 'claude-profiles') : '';
  return profiles && existsSync(profiles) ? profiles : join(HOME, 'Library', 'Application Support', 'orca', 'claude-profiles');
};

/** @returns {string[]} */
export function orcaClaudeProfileHomes() {
  const root = orcaClaudeProfilesDir();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && statSync(join(root, e.name, 'home'), { throwIfNoEntry: false })?.isDirectory())
    .map(e => join(root, e.name, 'home')).sort();
}

/** @returns {string[]} */
function claudeSheetPaths() {
  const configDir = claudeConfigDir();
  const rel = relative(resolve(orcaClaudeProfilesDir()), resolve(configDir));
  const inProfile = !rel.startsWith('..') && rel.split(sep).length === 2 && rel.endsWith(`${sep}home`);
  return inProfile ? [ORCA_PROFILE_SHEET_TARGET] : [join(configDir, 'pstack-models.md')];
}

/** @returns {Array<{ path: string, content: string }>} the model sheets setup writes on this machine */
export function pstackSheets() {
  const parsed = parseModels(readFileSync(join(ROOT, PSTACK_MODELS_REL), 'utf8'), readFileSync(join(ROOT, DISPATCH_REL), 'utf8'));
  const sheets = claudeSheetPaths().map(path => ({ path, content: renderSheet(parsed, 'claude') }));
  if (existsSync(opencodeDir())) sheets.push({ path: opencodeSheet(), content: renderSheet(parsed, 'opencode') });
  const geminiDir = join(HOME, '.gemini');
  if (existsSync(geminiDir)) sheets.push({ path: join(geminiDir, 'config', 'pstack-models.md'), content: renderSheet(parsed, 'agy') });
  return sheets;
}

/** @param {SetupCtx} ctx */
function syncClaudeRulesLink(ctx) {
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

/** @param {string} home @param {SetupCtx} ctx */
function syncOrcaProfileSheet(home, ctx) {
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

/** @param {unknown} x @returns {boolean} */
const isPlainObj = x => !!x && typeof x === 'object' && !Array.isArray(x);

const PSTACK_REF_RE = /("pstack-claude"\s*:\s*\{[\s\S]*?"source"\s*:\s*\{[\s\S]*?"ref"\s*:\s*")((?:[^"\\]|\\.)*)(")/g;

/**
 * @param {string} text
 * @param {string} desired
 * @returns {{ state: 'missing' } | { state: 'conflict' } | { state: 'same' } | { state: 'patched', text: string }}
 */
function patchPstackRef(text, desired) {
  let obj;
  try { obj = JSON.parse(text); } catch { return { state: 'conflict' }; }
  const extra = isPlainObj(obj) ? obj.extraKnownMarketplaces : null;
  if (extra === undefined) return { state: 'missing' };
  const entry = isPlainObj(extra) ? extra['pstack-claude'] : null;
  if (entry === undefined) return { state: 'missing' };
  const source = isPlainObj(entry) ? entry.source : null;
  if (!isPlainObj(source) || typeof source.ref !== 'string') return { state: 'conflict' };
  if (source.ref === desired) return { state: 'same' };
  const [m, ...rest] = text.matchAll(PSTACK_REF_RE);
  if (!m || rest.length) return { state: 'conflict' };
  const next = text.slice(0, m.index) + m[1] + desired + m[3] + text.slice(m.index + m[0].length);
  let nextObj;
  try { nextObj = JSON.parse(next); } catch { return { state: 'conflict' }; }
  const expected = { ...obj, extraKnownMarketplaces: { ...extra, 'pstack-claude': { ...entry, source: { ...source, ref: desired } } } };
  if (!isDeepStrictEqual(expected, nextObj)) return { state: 'conflict' };
  return { state: 'patched', text: next };
}

/** @param {string} filePath @param {string} ver @param {SetupCtx} ctx */
function syncOrcaProfileSettings(filePath, ver, ctx) {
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

/** @param {string} pinnedVer @param {SetupCtx} ctx */
export function pstackSheetsStep(pinnedVer, ctx) {
  for (const { path, content } of pstackSheets()) syncSheet(path, content, ctx);
  syncClaudeRulesLink(ctx);
  for (const home of orcaClaudeProfileHomes()) {
    syncOrcaProfileSheet(home, ctx);
    if (pinnedVer && (ctx.dry || isPinnedMarketplace(claudePstackMarketplace(home), pinnedVer))) syncOrcaProfileSettings(join(home, 'settings.json'), pinnedVer, ctx);
  }
  if (existsSync(opencodeDir())) syncOpencodeJson(opencodeJson(), opencodeSheet(), pinnedVer ? `github:${PSTACK_REPO}#v${pinnedVer}` : '', ctx);
}
