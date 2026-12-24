import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BANK, HOME, CFG, ROOT } from '../../infra/roots.mjs';
import { tryJson } from '../../infra/util.mjs';
import { AGY_HOOK_KEY, agyHooksFile } from '../../entity/agy-hooks.mjs';
import { pluginSourceDir } from './setup-plugin.mjs';
import { claudeRulesSheet, opencodeJson, opencodeSheet, pstackSheets, orcaClaudeProfileHomes, ORCA_PROFILE_SHEET_TARGET, PSTACK_RULES_LINK_TARGET } from './setup-pstack.mjs';
import { setupLockDir, skillsHome } from './setup.mjs';

const OPENCODE_SESSION_HANDLE_PLUGIN = './bank-session-handle';
let dryMode = false;

/** @param {string} st @param {string} p */
const say = (st, p) => console.log(`${st} ${p}`);

/** @param {string} path @param {string} expectedRoot */
function pointsTo(path, expectedRoot) {
  try {
    const raw = readlinkSync(path);
    const resolved = resolve(dirname(path), raw);
    if (resolved === expectedRoot || resolved.startsWith(expectedRoot + '/')) return true;
  } catch {}
  try {
    const real = realpathSync(path);
    if (real === expectedRoot || real.startsWith(expectedRoot + '/')) return true;
  } catch {}
  return false;
}

/** @param {string} path @param {string} expectedRoot */
function removeLink(path, expectedRoot) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return;
  if (!st.isSymbolicLink()) return say('skip', path);
  if (!pointsTo(path, expectedRoot)) return say('skip', path);

  if (dryMode) return say('would remove', path);
  try {
    unlinkSync(path);
    say('removed', path);
  } catch (e) {
    console.error(`bank uninstall: failed to remove ${path}: ${/** @type {Error} */ (e).message}`);
  }
}

function removeClaudeLinks() {
  for (const skillsDir of new Set([skillsHome(), join(HOME, '.claude', 'skills')])) {
    if (!existsSync(skillsDir)) continue;
    for (const f of readdirSync(skillsDir)) removeLink(join(skillsDir, f), ROOT);
  }
  const agentsDir = join(HOME, '.claude', 'agents');
  if (existsSync(agentsDir)) {
    for (const f of readdirSync(agentsDir)) removeLink(join(agentsDir, f), ROOT);
  }
}

/** @param {string} oc */
function removeOpencodeCliPlugin(oc) {
  const file = join(oc, 'cli.json');
  const cfg = tryJson(file);
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || !Array.isArray(cfg.plugins)) return;
  if (!cfg.plugins.includes(OPENCODE_SESSION_HANDLE_PLUGIN)) return;
  if (dryMode) return say('would remove', `${file} ${OPENCODE_SESSION_HANDLE_PLUGIN}`);
  cfg.plugins = cfg.plugins.filter((/** @type {unknown} */ p) => p !== OPENCODE_SESSION_HANDLE_PLUGIN);
  try {
    writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
    say('removed', `${file} ${OPENCODE_SESSION_HANDLE_PLUGIN}`);
  } catch (e) {
    console.error(`bank uninstall: failed to update ${file}: ${/** @type {Error} */ (e).message}`);
  }
}

function removeOpencodeLinks() {
  const oc = join(HOME, '.config', 'opencode');
  if (!existsSync(oc)) return;
  removeLink(join(oc, 'plugins', 'memory-bank.js'), ROOT);
  removeLink(join(oc, 'bank-session-handle'), ROOT);
  removeOpencodeCliPlugin(oc);
  const ocAgents = join(oc, 'agents');
  if (existsSync(ocAgents)) {
    for (const f of readdirSync(ocAgents)) removeLink(join(ocAgents, f), ROOT);
  }
  const ocCmds = join(oc, 'commands');
  if (existsSync(ocCmds)) {
    for (const f of readdirSync(ocCmds)) removeLink(join(ocCmds, f), ROOT);
  }
}

function removeAgyHooks() {
  const file = agyHooksFile(HOME);
  const hooks = tryJson(file);
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks) || !Object.hasOwn(hooks, AGY_HOOK_KEY)) return;
  if (dryMode) return say('would remove', `${file} ${AGY_HOOK_KEY}`);
  delete hooks[AGY_HOOK_KEY];
  try {
    writeFileSync(file, JSON.stringify(hooks, null, 2) + '\n');
    say('removed', `${file} ${AGY_HOOK_KEY}`);
  } catch (e) {
    console.error(`bank uninstall: failed to update ${file}: ${/** @type {Error} */ (e).message}`);
  }
}

function removeAgyLinks() {
  const dir = join(HOME, '.gemini', 'config', 'skills');
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) removeLink(join(dir, name), ROOT);
}

function removeGlobalInstructionLinks() {
  const target = join(ROOT, 'prompts', 'global');
  removeLink(join(HOME, '.claude', 'CLAUDE.md'), target);
  removeLink(join(HOME, '.gemini', 'GEMINI.md'), target);
}

/** @param {string} path @param {string} content @returns {boolean} true when the sheet is (or would be) gone */
function removeSheet(path, content) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return true;
  let current = null;
  try { if (st.isFile()) current = readFileSync(path, 'utf8'); } catch {}
  if (current !== content) { say('skip', path); return false; }
  if (dryMode) { say('would remove', path); return true; }
  try {
    unlinkSync(path);
    say('removed', path);
    return true;
  } catch (e) {
    console.error(`bank uninstall: failed to remove ${path}: ${/** @type {Error} */ (e).message}`);
    return false;
  }
}

function removeOpencodeSheetInstruction() {
  const file = opencodeJson(), sheet = opencodeSheet();
  const obj = tryJson(file);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Array.isArray(obj.instructions) || !obj.instructions.includes(sheet)) return;
  if (dryMode) return say('would remove', `${file} ${sheet}`);
  obj.instructions = obj.instructions.filter((/** @type {unknown} */ p) => p !== sheet);
  if (!obj.instructions.length) delete obj.instructions;
  try {
    writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
    say('removed', `${file} ${sheet}`);
  } catch (e) {
    console.error(`bank uninstall: failed to update ${file}: ${/** @type {Error} */ (e).message}`);
  }
}

/** @param {string} path @param {string} target */
function removeExactLink(path, target) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return;
  let raw = '';
  if (st.isSymbolicLink()) try { raw = readlinkSync(path); } catch {}
  if (raw !== target) return say('skip', path);
  if (dryMode) return say('would remove', path);
  try {
    unlinkSync(path);
    say('removed', path);
  } catch (e) {
    console.error(`bank uninstall: failed to remove ${path}: ${/** @type {Error} */ (e).message}`);
  }
}

function removePstackSheets() {
  for (const { path, content } of pstackSheets()) {
    const gone = removeSheet(path, content);
    if (gone && path === opencodeSheet()) removeOpencodeSheetInstruction();
  }
  removeExactLink(claudeRulesSheet(), PSTACK_RULES_LINK_TARGET);
  for (const home of orcaClaudeProfileHomes()) removeExactLink(join(home, 'pstack-models.md'), ORCA_PROFILE_SHEET_TARGET);
}

function removePluginSource() {
  const dir = pluginSourceDir();
  if (!existsSync(dir)) return;
  if (dryMode) return say('would remove', dir);
  rmSync(dir, { recursive: true, force: true });
  say('removed', dir);
}

function removeEmptyConfigDir() {
  if (dryMode || !existsSync(CFG)) return;
  try {
    const lockDir = setupLockDir();
    if (existsSync(lockDir) && readdirSync(lockDir).length === 0) rmdirSync(lockDir);
  } catch {}
  try {
    if (readdirSync(CFG).length === 0) rmdirSync(CFG);
  } catch {}
}

function removePlugin() {
  let pluginFail = 0;
  /** @param {...string} a */
  const claude = (...a) => spawnSync('claude', a, { encoding: 'utf8' });
  const list = claude('plugin', 'list');
  if (/** @type {NodeJS.ErrnoException | undefined} */ (list.error)?.code === 'ENOENT') {
    console.log('claude not found; run:');
    console.log('  claude plugin uninstall luna-bank@luna-bank');
    console.log('  claude plugin marketplace remove luna-bank');
    return { failed: 0, confirmed: false };
  }
  if (list.error || list.status !== 0) {
    console.error('bank uninstall: claude plugin list failed');
    return { failed: 1, confirmed: false };
  }
  const mkts = claude('plugin', 'marketplace', 'list');
  if (mkts.error || mkts.status !== 0) {
    console.error('bank uninstall: claude plugin marketplace list failed');
    return { failed: 1, confirmed: false };
  }
  const pCmds = [];
  if (/luna-bank@luna-bank/.test(list.stdout || '')) pCmds.push(['plugin', 'uninstall', 'luna-bank@luna-bank']);
  if (/\bluna-bank\b/.test(mkts.stdout || '')) pCmds.push(['plugin', 'marketplace', 'remove', 'luna-bank']);
  for (const c of pCmds) {
    if (dryMode) { say('would run', `claude ${c.join(' ')}`); continue; }
    const r = spawnSync('claude', c, { stdio: 'inherit' });
    if (r.error || r.status !== 0) { console.error(`bank uninstall: claude ${c.join(' ')} failed`); pluginFail++; }
  }
  return { failed: pluginFail, confirmed: pluginFail === 0 };
}

/** @param {string[]} [args] */
export function uninstall(args = []) {
  dryMode = args.includes('--dry');
  removeLink(join(HOME, '.local', 'bin', 'bank'), ROOT);
  removeLink(join(CFG, 'framework'), ROOT);
  const bankTarget = existsSync(BANK) ? realpathSync(BANK) : resolve(BANK);
  removeLink(join(CFG, 'bank'), bankTarget);
  removeGlobalInstructionLinks();
  removeClaudeLinks();
  removePstackSheets();
  removeLink(join(HOME, '.agents', 'playbooks', 'bank.md'), ROOT);
  removeLink(join(HOME, '.agents', 'playbooks', 'orca.md'), ROOT);
  removeOpencodeLinks();
  removeAgyHooks();
  removeAgyLinks();
  const { failed, confirmed } = removePlugin();
  if (confirmed) removePluginSource();
  removeEmptyConfigDir();
  return failed ? 1 : 0;
}
