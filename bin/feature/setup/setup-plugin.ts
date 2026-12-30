// Setup plugin step: installs the Claude plugin and marketplace files into the bank config folder.
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cfgDir, homeDir, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { withLock } from '../../infra/lock.ts';
import { isRecord, readJson, tryJson } from '../../infra/util.ts';

const PLUGIN_KEY = 'luna-bank@luna-bank';
const MARKETPLACE_NAME = 'luna-bank';
const PLUGIN_FILES = ['.claude-plugin/marketplace.json', 'hooks/hooks.json'];
const PLUGIN_DIRS = ['prompts/commands', 'prompts/agents'];
const PLUGIN_MANIFEST_REL = '.claude-plugin/plugin.json';

/** @param {string} [dir] */
export const pluginSourceDir = (dir = cfgDir()) => join(dir, 'plugin-source');

function safeRealpath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function sameDirPath(a: string, b: string): boolean {
  return Boolean(a && b) && safeRealpath(a) === safeRealpath(b);
}

function listFilesSorted(root: string, dir: string = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) listFilesSorted(root, full, out);
    else if (st.isFile()) out.push(relative(root, full));
  }
  return out;
}

function computePluginVersion(dir: string, manifestRaw: Buffer): string {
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

function withPluginLock<T>(dir: string, fn: () => T): T {
  return withLock(dir, fn, {
    waitMs: cfg('timeouts.setup_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('timeouts.lock_poll_ms'),
    label: 'plugin setup',
  });
}

function assertManifestInputs(tmpDir: string, manifest: Record<string, unknown>): void {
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

function stagePluginSourceUnlocked(repoRoot: string, stageDir: string): string {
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
    if (!isRecord(manifest)) throw new Error(`bank setup: ${PLUGIN_MANIFEST_REL} must be a JSON object`);
    assertManifestInputs(tmpDir, manifest);
    const version = computePluginVersion(tmpDir, manifestRaw);
    manifest.version = version;
    writeFileSync(join(tmpDir, PLUGIN_MANIFEST_REL), JSON.stringify(manifest, null, 2) + '\n');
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
          console.error(`bank setup: failed to restore ${stageDir}: ${(restoreErr as Error).message}`);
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

function marketplaceNeedsMigration(claudeDir: string, stageDir: string): boolean {
  const known = tryJson(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  if (!isRecord(known)) return false;
  const mkt = known[MARKETPLACE_NAME];
  if (!isRecord(mkt)) return false;
  const source = isRecord(mkt.source) ? mkt.source : {};
  const mktPath = typeof source.path === 'string' ? source.path : typeof mkt.installLocation === 'string' ? mkt.installLocation : '';
  return !sameDirPath(mktPath, stageDir);
}

type PluginCtx = {
  dry: boolean;
  say: (st: string, p: string, t?: string) => void;
  runClaude: (cmds: string[][], ok?: string) => boolean;
  addConflict: () => void;
};

function prunePluginCache(claudeDir: string, ctx: PluginCtx) {
  const cacheRoot = join(claudeDir, 'plugins', 'cache', MARKETPLACE_NAME, MARKETPLACE_NAME);
  if (!existsSync(cacheRoot)) return;
  const installed = tryJson(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const pluginEntries = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins[PLUGIN_KEY] : null;
  const entries: unknown[] = Array.isArray(pluginEntries) ? pluginEntries : [];
  const realCacheRoot = safeRealpath(cacheRoot);
  const activeVersions: Set<string> = new Set();
  const activePaths: Set<string> = new Set();
  for (const rawEntry of entries) {
    const e = isRecord(rawEntry) ? rawEntry : {};
    if (typeof e.version === 'string' && e.version.trim()) activeVersions.add(e.version.trim());
    if (typeof e.installPath === 'string' && e.installPath.trim()) {
      const rp = safeRealpath(e.installPath.trim());
      activePaths.add(rp);
      if (dirname(rp) === realCacheRoot) activeVersions.add(basename(rp));
    }
  }
  if (activeVersions.size === 0 && activePaths.size === 0) return;
  let children: string[] = [];
  try { children = readdirSync(cacheRoot); } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return;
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

function runPluginStep(ctx: PluginCtx, stageDir: string, claudeDir: string) {
  if (!ctx.dry) stagePluginSourceUnlocked(ROOT, stageDir);
  const addCmds = [['plugin', 'marketplace', 'add', stageDir], ['plugin', 'install', PLUGIN_KEY]];
  const updateCmds = [['plugin', 'marketplace', 'update', MARKETPLACE_NAME], ['plugin', 'update', PLUGIN_KEY]];
  const list = spawnSync('claude', ['plugin', 'list'], { encoding: 'utf8' });
  if ((list.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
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

export function pluginStep(ctx: PluginCtx) {
  const stageDir = pluginSourceDir();
  const claudeDir = cfg('paths.claude_config_dir') || join(homeDir(), '.claude');
  if (ctx.dry) { runPluginStep(ctx, stageDir, claudeDir); return; }
  withPluginLock(dirname(stageDir), () => runPluginStep(ctx, stageDir, claudeDir));
}
