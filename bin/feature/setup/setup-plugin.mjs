import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { CFG, HOME, ROOT } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { safePath } from '../../infra/fs.mjs';
import { withLock } from '../../infra/lock.mjs';
import { readJson, tryJson } from '../../infra/util.mjs';

const PLUGIN_KEY = 'luna-bank@luna-bank';
const MARKETPLACE_NAME = 'luna-bank';
const PLUGIN_FILES = ['.claude-plugin/marketplace.json', 'hooks/hooks.json'];
const PLUGIN_DIRS = ['prompts/commands', 'prompts/agents'];
const PLUGIN_MANIFEST_REL = '.claude-plugin/plugin.json';
const STAGED_MANIFEST = '.luna-bank-staged.json';

/** @param {string} [cfgDir] */
export const pluginSourceDir = (cfgDir = CFG) => join(cfgDir, 'plugin-source');

/** @param {string} p */
function safeRealpath(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** @param {string} a @param {string} b */
function sameDirPath(a, b) {
  return Boolean(a && b) && safeRealpath(a) === safeRealpath(b);
}

/** @param {string} root @param {string} [dir] @param {string[]} [out] */
function listFilesSorted(root, dir = root, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) listFilesSorted(root, full, out);
    else if (st.isFile()) out.push(relative(root, full));
  }
  return out;
}

/** @param {string} root @param {string} [dir] @param {string[]} [out] */
function listEntriesSorted(root, dir = root, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, e.name);
    if (e.isDirectory()) listEntriesSorted(root, full, out);
    else out.push(relative(root, full));
  }
  return out.sort();
}

/** @param {string} dir */
function readStagedManifest(dir) {
  const raw = tryJson(join(dir, STAGED_MANIFEST));
  return Array.isArray(raw?.files) ? raw.files.filter(f => typeof f === 'string') : null;
}

/** @param {string} repoRoot */
function repoPluginFiles(repoRoot) {
  const out = [PLUGIN_MANIFEST_REL];
  for (const rel of PLUGIN_FILES) if (existsSync(join(repoRoot, rel))) out.push(rel);
  for (const rel of PLUGIN_DIRS) {
    const src = join(repoRoot, rel);
    if (existsSync(src)) for (const sub of listEntriesSorted(src)) out.push(join(rel, sub));
  }
  return out;
}

/** @param {string} repoRoot @param {string} stageDir */
function stageConflicts(repoRoot, stageDir) {
  const owned = readStagedManifest(stageDir);
  if (!owned) return [];
  const staged = repoPluginFiles(repoRoot);
  return listEntriesSorted(stageDir).filter(rel => !owned.includes(rel) &&
    staged.some(s => s === rel || s.startsWith(rel + sep) || rel.startsWith(s + sep)));
}

/** @param {string} dir @param {Set<string>} owned @param {Set<string>} staged @param {string} target */
function carryUnowned(dir, owned, staged, target) {
  for (const rel of listEntriesSorted(dir)) {
    if (owned.has(rel) || staged.has(rel)) continue;
    const src = join(dir, rel), dest = join(target, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (lstatSync(src).isSymbolicLink()) symlinkSync(readlinkSync(src), dest);
    else cpSync(src, dest);
  }
}

/** @param {string} dir */
function removeEmptyDirs(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) removeEmptyDirs(join(dir, e.name));
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/** @param {string} dir @param {Buffer} manifestRaw */
function computePluginVersion(dir, manifestRaw) {
  const hash = createHash('sha256');
  for (const rel of listFilesSorted(dir)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(dir, rel)));
    hash.update('\0');
  }
  hash.update(PLUGIN_MANIFEST_REL);
  hash.update('\0');
  hash.update(manifestRaw);
  return hash.digest('hex').slice(0, 12);
}

/** @template T @param {string} dir @param {() => T} fn @returns {T} */
function withPluginLock(dir, fn) {
  return withLock(dir, fn, {
    waitMs: cfg('timeouts.setup_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('timeouts.lock_poll_ms'),
    label: 'plugin setup',
  });
}

/** @param {string} tmpDir @param {{ commands?: unknown, agents?: unknown }} manifest */
function assertManifestInputs(tmpDir, manifest) {
  if (typeof manifest.commands === 'string' && !existsSync(join(tmpDir, manifest.commands))) {
    throw new Error(`bank setup: missing required plugin commands path: ${manifest.commands}`);
  }
  if (Array.isArray(manifest.agents)) {
    for (const agentRel of manifest.agents) {
      if (typeof agentRel === 'string' && !existsSync(join(tmpDir, agentRel))) {
        throw new Error(`bank setup: missing required plugin agent: ${agentRel}`);
      }
    }
  }
}

/** @param {string} repoRoot @param {string} stageDir */
function stagePluginSourceUnlocked(repoRoot, stageDir) {
  mkdirSync(dirname(stageDir), { recursive: true });
  const token = `${process.pid}.${randomUUID()}`;
  const tmpDir = `${stageDir}.${token}.tmp`;
  const backupDir = `${stageDir}.${token}.old`;
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  try {
    for (const rel of PLUGIN_FILES) {
      const src = join(repoRoot, rel);
      if (!existsSync(src)) throw new Error(`bank setup: missing required plugin file: ${rel}`);
      const dest = join(tmpDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest);
    }
    for (const rel of PLUGIN_DIRS) {
      const src = join(repoRoot, rel);
      if (!existsSync(src)) throw new Error(`bank setup: missing required plugin directory: ${rel}`);
      const dest = join(tmpDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest, { recursive: true });
    }
    const manifestSrc = join(repoRoot, PLUGIN_MANIFEST_REL);
    if (!existsSync(manifestSrc)) throw new Error(`bank setup: missing required plugin manifest: ${PLUGIN_MANIFEST_REL}`);
    const manifestRaw = readFileSync(manifestSrc);
    const manifest = readJson(manifestSrc);
    assertManifestInputs(tmpDir, manifest);
    const version = computePluginVersion(tmpDir, manifestRaw);
    manifest.version = version;
    writeFileSync(join(tmpDir, PLUGIN_MANIFEST_REL), JSON.stringify(manifest, null, 2) + '\n');
    const staged = listEntriesSorted(tmpDir), stagedSet = new Set(staged);
    if (existsSync(stageDir)) carryUnowned(stageDir, new Set(readStagedManifest(stageDir) ?? stagedSet), stagedSet, tmpDir);
    writeFileSync(join(tmpDir, STAGED_MANIFEST), JSON.stringify({ files: [...stagedSet, STAGED_MANIFEST].sort() }, null, 2) + '\n');
    let backedUp = false;
    if (existsSync(stageDir)) {
      renameSync(stageDir, backupDir);
      backedUp = true;
    }
    try {
      renameSync(tmpDir, stageDir);
    } catch (swapErr) {
      if (backedUp && !existsSync(stageDir) && existsSync(backupDir)) {
        try { renameSync(backupDir, stageDir); } catch (restoreErr) {
          console.error(`bank setup: failed to restore ${stageDir}: ${/** @type {Error} */ (restoreErr).message}`);
        }
      }
      throw swapErr;
    }
    if (backedUp) rmSync(backupDir, { recursive: true, force: true });
    return version;
  } catch (e) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
}

/** @param {string} dir @param {{ dry: boolean, say: (st: string, p: string) => void }} ctx */
export function removePluginSource(dir, ctx) {
  if (!existsSync(dir)) return;
  const owned = new Set(readStagedManifest(dir) ?? repoPluginFiles(ROOT));
  owned.add(STAGED_MANIFEST);
  const targets = [...owned].map(rel => safePath(dir, rel)).filter(p => {
    if (!p) return false;
    try { lstatSync(p); return true; } catch { return false; }
  });
  if (ctx.dry) {
    if (targets.length === listEntriesSorted(dir).length) ctx.say('would remove', dir);
    else for (const p of targets) ctx.say('would remove', p);
    return;
  }
  for (const p of targets) rmSync(p, { force: true });
  removeEmptyDirs(dir);
  if (existsSync(dir)) ctx.say('skip', dir);
  else ctx.say('removed', dir);
}

/** @param {string} claudeDir @param {string} stageDir */
function marketplaceNeedsMigration(claudeDir, stageDir) {
  const known = tryJson(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  const mkt = known?.[MARKETPLACE_NAME];
  if (!mkt) return false;
  const mktPath = mkt?.source?.path || mkt?.installLocation || '';
  return !sameDirPath(mktPath, stageDir);
}

/**
 * @param {string} claudeDir
 * @param {{ dry: boolean, say: (st: string, p: string, t?: string) => void }} ctx
 */
export function prunePluginCache(claudeDir, ctx) {
  const cacheRoot = join(claudeDir, 'plugins', 'cache', MARKETPLACE_NAME, MARKETPLACE_NAME);
  if (!existsSync(cacheRoot)) return;
  const installed = tryJson(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const entries = Array.isArray(installed?.plugins?.[PLUGIN_KEY]) ? installed.plugins[PLUGIN_KEY] : [];
  const realCacheRoot = safeRealpath(cacheRoot);
  /** @type {Set<string>} */
  const activeVersions = new Set();
  /** @type {Set<string>} */
  const activePaths = new Set();
  for (const e of entries) {
    if (typeof e?.version === 'string' && e.version.trim()) activeVersions.add(e.version.trim());
    if (typeof e?.installPath === 'string' && e.installPath.trim()) {
      const rp = safeRealpath(e.installPath.trim());
      activePaths.add(rp);
      if (dirname(rp) === realCacheRoot) activeVersions.add(basename(rp));
    }
  }
  if (activeVersions.size === 0 && activePaths.size === 0) return;
  /** @type {string[]} */
  let children = [];
  try { children = readdirSync(cacheRoot); } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT') return;
    throw e;
  }
  const hasActiveChild = children.some(name => activeVersions.has(name) || activePaths.has(safeRealpath(join(cacheRoot, name))));
  if (!hasActiveChild) return;
  for (const name of children) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue;
    const target = join(cacheRoot, name);
    if (dirname(target) !== cacheRoot) continue;
    if (activeVersions.has(name) || activePaths.has(safeRealpath(target))) continue;
    if (ctx.dry) { ctx.say('would remove', target); continue; }
    rmSync(target, { recursive: true, force: true });
    ctx.say('removed', target);
  }
}

/**
 * @param {{
 *   dry: boolean,
 *   say: (st: string, p: string, t?: string) => void,
 *   runClaude: (cmds: string[][], ok?: string) => boolean,
 *   addConflict: () => void,
 * }} ctx
 * @param {string} stageDir
 * @param {string} claudeDir
 */
function runPluginStep(ctx, stageDir, claudeDir) {
  const conflicts = stageConflicts(ROOT, stageDir);
  if (conflicts.length) {
    for (const rel of conflicts) { ctx.addConflict(); ctx.say('conflict', join(stageDir, rel)); }
    console.log('bank setup: plugin luna-bank not updated; move the files above out of plugin-source, then rerun bank setup');
    return;
  }
  if (!ctx.dry) stagePluginSourceUnlocked(ROOT, stageDir);
  const addCmds = [['plugin', 'marketplace', 'add', stageDir], ['plugin', 'install', PLUGIN_KEY]];
  const updateCmds = [['plugin', 'marketplace', 'update', MARKETPLACE_NAME], ['plugin', 'update', PLUGIN_KEY]];
  const list = spawnSync('claude', ['plugin', 'list'], { encoding: 'utf8' });
  if (/** @type {NodeJS.ErrnoException | undefined} */ (list.error)?.code === 'ENOENT') {
    console.log('claude not found; run:');
    for (const c of addCmds) console.log(`  claude ${c.join(' ')}`);
    return;
  }
  if (list.error || list.status !== 0) {
    console.log('bank setup: claude plugin list failed');
    ctx.addConflict();
    return;
  }
  const installed = /luna-bank/.test(list.stdout || '');
  const migrate = marketplaceNeedsMigration(claudeDir, stageDir);
  let ok = false;
  if (installed && !migrate) {
    ctx.say('ok', 'plugin luna-bank');
    ok = ctx.runClaude(updateCmds, 'updated');
  } else if (migrate) {
    ok = ctx.runClaude([['plugin', 'marketplace', 'remove', MARKETPLACE_NAME], ...addCmds], 'updated');
  } else {
    ok = ctx.runClaude(addCmds);
  }
  if (ok) prunePluginCache(claudeDir, ctx);
}

/**
 * @param {{
 *   dry: boolean,
 *   say: (st: string, p: string, t?: string) => void,
 *   runClaude: (cmds: string[][], ok?: string) => boolean,
 *   addConflict: () => void,
 * }} ctx
 */
export function pluginStep(ctx) {
  const stageDir = pluginSourceDir();
  const claudeDir = cfg('paths.claude_config_dir') || join(HOME, '.claude');
  if (ctx.dry) { runPluginStep(ctx, stageDir, claudeDir); return; }
  withPluginLock(dirname(stageDir), () => runPluginStep(ctx, stageDir, claudeDir));
}
