// Uninstall command: removes the links, hooks, plugin and pstack install that setup created.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BANK, HOME, CFG, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { tryJson } from '../../infra/util.ts';
import { AGY_HOOK_KEY, agyHooksFile } from '../../entity/agy-hooks.ts';
import { GENERATED_LINE } from '../../entity/pstack-models.ts';
import { discoverManagedBots, orcaBotsDir } from '../../entity/bot.ts';
import { soulStateFile } from './setup-bots.ts';
import { pluginSourceDir } from './setup-plugin.ts';
import { claudeRulesSheet, opencodeJson, opencodeSheet, pstackSheets, orcaClaudeProfileHomes, ORCA_PROFILE_SHEET_TARGET, PSTACK_RULES_LINK_TARGET } from './setup-pstack.ts';
import { commandLinkName, frameworkSkills, opencodeAgentLinks, opencodeCommandLinks, ownedFrameworkLink, setupLockDir, skillsHome } from './setup.ts';
import { usageError } from '../../infra/help.ts';

const OPENCODE_SESSION_HANDLE_PLUGIN = './bank-session-handle';
const PSTACK_OC_PLUGIN_RE = /^github:michael-denyer\/pstack-claude(?:$|#)/;
let dryMode = false;
let failures = 0;

/** @param {string} st @param {string} p */
const say = (st, p) => console.log(`${st} ${p}`);

/** @param {string} verb @param {string} path @param {unknown} e */
function failRemove(verb, path, e) {
  failures++;
  console.error(`bank uninstall: failed to ${verb} ${path}: ${/** @type {Error} */ (e).message}`);
}

/** @param {string} path */
function linkText(path) {
  try { return readlinkSync(path); } catch { return ''; }
}

/** @param {string} path @param {string | string[] | undefined} target */
function removeLink(path, target) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return;
  const targets = Array.isArray(target) ? target : [target];
  if (!st.isSymbolicLink() || !targets.includes(linkText(path))) return say('skip', path);
  if (dryMode) return say('would remove', path);
  try {
    unlinkSync(path);
    say('removed', path);
  } catch (e) {
    failRemove('remove', path, e);
  }
}

function removeBankCliLink() {
  const path = join(HOME, '.local', 'bin', 'bank');
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return;
  if (!st.isSymbolicLink() || (linkText(path) !== join(ROOT, 'bin', 'bank.ts') && !ownedFrameworkLink(path))) return say('skip', path);
  if (dryMode) return say('would remove', path);
  try {
    unlinkSync(path);
    say('removed', path);
  } catch (e) {
    failRemove('remove', path, e);
  }
}

/** @param {string} dir @param {Map<string, string>} links @param {(target: string) => string} nameOf */
function removeLinksIn(dir, links, nameOf) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), text = linkText(path);
    const retired = text.startsWith(join(ROOT, 'prompts') + sep) && !existsSync(text) && nameOf(text) === name;
    removeLink(path, retired ? text : links.get(name));
  }
}

/** @param {string} dir */
const removeSkillLinks = dir => removeLinksIn(dir, new Map(frameworkSkills()), basename);

function removeClaudeLinks() {
  for (const dir of new Set([skillsHome(), join(HOME, '.claude', 'skills')])) removeSkillLinks(dir);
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
    failRemove('update', file, e);
  }
}

function removeOpencodeLinks() {
  const oc = join(HOME, '.config', 'opencode');
  if (!existsSync(oc)) return;
  removeLink(join(oc, 'plugins', 'memory-bank.js'), join(ROOT, 'adapters', 'opencode', 'bank.js'));
  removeLink(join(oc, 'bank-session-handle'), join(ROOT, 'adapters', 'opencode', 'session-handle'));
  removeOpencodeCliPlugin(oc);
  removeLinksIn(join(oc, 'agents'), opencodeAgentLinks(), basename);
  removeLinksIn(join(oc, 'commands'), opencodeCommandLinks(), commandLinkName);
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
    failRemove('update', file, e);
  }
}

function removeGlobalInstructionLinks() {
  const target = join(ROOT, 'prompts', 'global', 'CLAUDE.md');
  removeLink(join(HOME, '.claude', 'CLAUDE.md'), target);
  removeLink(join(HOME, '.gemini', 'GEMINI.md'), target);
}

/** @param {string} path @returns {boolean} true when the sheet is (or would be) gone */
function removeSheet(path) {
  let st = null;
  try { st = lstatSync(path); } catch {}
  if (!st) return true;
  let current = null;
  try { if (st.isFile()) current = readFileSync(path, 'utf8'); } catch {}
  if (current === null || !current.includes(GENERATED_LINE)) { say('skip', path); return false; }
  if (dryMode) { say('would remove', path); return true; }
  try {
    unlinkSync(path);
    say('removed', path);
    return true;
  } catch (e) {
    failRemove('remove', path, e);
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
    failRemove('update', file, e);
  }
}

function removePstackSheets() {
  for (const { path } of pstackSheets()) {
    const gone = removeSheet(path);
    if (gone && path === opencodeSheet()) removeOpencodeSheetInstruction();
  }
  removeLink(claudeRulesSheet(), PSTACK_RULES_LINK_TARGET);
  for (const home of orcaClaudeProfileHomes()) removeLink(join(home, 'pstack-models.md'), ORCA_PROFILE_SHEET_TARGET);
}

function removePluginSource() {
  const dir = pluginSourceDir();
  if (!existsSync(dir)) return;
  if (dryMode) return say('would remove', dir);
  try {
    rmSync(dir, { recursive: true, force: true });
    say('removed', dir);
  } catch (e) {
    failRemove('remove', dir, e);
  }
}

function reportKeptPstack() {
  const claudeDir = cfg('paths.claude_config_dir') || join(HOME, '.claude');
  const installed = tryJson(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const pstackEntries = installed?.plugins?.['pstack@pstack-claude'];
  if (Array.isArray(pstackEntries) && pstackEntries.length) {
    const ver = pstackEntries.find(x => x?.scope === 'user')?.version || pstackEntries[0]?.version || '';
    say('kept', ver ? `pstack plugin (claude): pstack@pstack-claude ${ver}` : 'pstack plugin (claude): pstack@pstack-claude');
  }
  const mkts = tryJson(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  if (mkts?.['pstack-claude']) {
    say('kept', 'pstack marketplace (claude): pstack-claude');
  }
  const agyPstack = join(HOME, '.gemini', 'config', 'plugins', 'pstack');
  if (existsSync(agyPstack)) {
    say('kept', `pstack plugin (agy): ${agyPstack}`);
  }
  const ocFile = opencodeJson();
  const ocCfg = tryJson(ocFile);
  const ocPstack = Array.isArray(ocCfg?.plugins)
    ? ocCfg.plugins.filter((/** @type {unknown} */ x) => typeof x === 'string' && PSTACK_OC_PLUGIN_RE.test(x))
    : [];
  for (const entry of ocPstack) {
    say('kept', `pstack plugin (opencode): ${ocFile} ${entry}`);
  }
}

function reportKeptBots() {
  const state = soulStateFile();
  if (existsSync(state)) {
    say('kept', `bot soul hashes: ${state}`);
  }
  for (const entry of discoverManagedBots(orcaBotsDir())) {
    if (entry.kind !== 'template') continue;
    const soul = join(entry.dir, 'SOUL.md');
    if (existsSync(soul)) say('kept', `bot SOUL.md: ${soul}`);
  }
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
  if ((list.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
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
  const extra = args.filter(a => a !== '--dry');
  if (extra.length) { console.error(usageError('uninstall', `bank: uninstall: unknown argument ${extra[0]}`)); return 2; }
  dryMode = args.includes('--dry');
  failures = 0;
  removeBankCliLink();
  removeLink(join(CFG, 'framework'), ROOT);
  const bankTarget = existsSync(BANK) ? realpathSync(BANK) : resolve(BANK);
  removeLink(join(CFG, 'bank'), bankTarget);
  removeGlobalInstructionLinks();
  removeClaudeLinks();
  removePstackSheets();
  removeLink(join(HOME, '.agents', 'playbooks', 'bank.md'), join(ROOT, 'prompts', 'pstack', 'bank.md'));
  removeLink(join(HOME, '.agents', 'playbooks', 'orca.md'), join(ROOT, 'prompts', 'pstack', 'orca.md'));
  removeOpencodeLinks();
  removeAgyHooks();
  removeSkillLinks(join(HOME, '.gemini', 'config', 'skills'));
  const { failed, confirmed } = removePlugin();
  failures += failed;
  if (confirmed) removePluginSource();
  removeEmptyConfigDir();
  reportKeptPstack();
  reportKeptBots();
  return failures ? 1 : 0;
}
