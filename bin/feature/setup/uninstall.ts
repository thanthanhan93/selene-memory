// Uninstall command: removes the links, hooks, plugin and pstack install that setup created.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { bankDir, homeDir, cfgDir, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { isRecord, tryJson } from '../../infra/util.ts';
import { AGY_AGENTS_GENERATED_LINE, agyAgentsDir } from '../../entity/agy-agents.ts';
import { AGY_HOOK_KEY, agyHooksFile } from '../../entity/agy-hooks.ts';
import { GENERATED_LINE } from '../../entity/pstack-models.ts';
import { BOT_SHARED_SKILLS, discoverManagedBots, orcaBotsDir } from '../../entity/bot.ts';
import { soulStateFile } from './setup-bots.ts';
import { pluginSourceDir } from './setup-plugin.ts';
import { claudeRulesSheet, opencodeJson, opencodeSheet, pstackSheets, orcaClaudeProfileHomes, orcaProfileSheetTarget, PSTACK_RULES_LINK_TARGET } from './setup-pstack.ts';
import { commandLinkName, frameworkSkills, opencodeAgentLinks, opencodeCommandLinks, setupLockDir, skillsHome } from './setup.ts';
import { usageError } from '../../infra/help.ts';

const OPENCODE_SESSION_HANDLE_PLUGIN = './bank-session-handle';
const PSTACK_OC_PLUGIN_RE = /^github:michael-denyer\/pstack-claude(?:$|#)/;
let dryMode = false;
let failures = 0;

const say = (st: string, p: string) => console.log(`${st} ${p}`);

function failRemove(verb: string, path: string, e: unknown) {
  failures++;
  console.error(`bank uninstall: failed to ${verb} ${path}: ${(e as Error).message}`);
}

function linkText(path: string) {
  try { return readlinkSync(path); } catch { return ''; }
}

function removeLink(path: string, target: string | string[] | undefined) {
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

function removeLinksIn(dir: string, links: Map<string, string>, nameOf: (target: string) => string) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), text = linkText(path);
    const retired = text.startsWith(join(ROOT, 'prompts') + sep) && !existsSync(text) && nameOf(text) === name;
    removeLink(path, retired ? text : links.get(name));
  }
}

const removeSkillLinks = (dir: string) => removeLinksIn(dir, new Map(frameworkSkills()), basename);

function removeClaudeLinks() {
  for (const dir of new Set([skillsHome(), join(homeDir(), '.claude', 'skills')])) removeSkillLinks(dir);
}

function removeOpencodeCliPlugin(oc: string) {
  const file = join(oc, 'cli.json');
  const cfg = tryJson(file);
  if (!isRecord(cfg) || !Array.isArray(cfg.plugins)) return;
  if (!cfg.plugins.includes(OPENCODE_SESSION_HANDLE_PLUGIN)) return;
  if (dryMode) return say('would remove', `${file} ${OPENCODE_SESSION_HANDLE_PLUGIN}`);
  cfg.plugins = cfg.plugins.filter((p: unknown) => p !== OPENCODE_SESSION_HANDLE_PLUGIN);
  try {
    writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
    say('removed', `${file} ${OPENCODE_SESSION_HANDLE_PLUGIN}`);
  } catch (e) {
    failRemove('update', file, e);
  }
}

function removeOpencodeLinks() {
  const oc = join(homeDir(), '.config', 'opencode');
  if (!existsSync(oc)) return;
  removeLink(join(oc, 'plugins', 'memory-bank.js'), join(ROOT, 'adapters', 'opencode', 'bank.js'));
  removeLink(join(oc, 'bank-session-handle'), join(ROOT, 'adapters', 'opencode', 'session-handle'));
  removeOpencodeCliPlugin(oc);
  removeLinksIn(join(oc, 'agents'), opencodeAgentLinks(), basename);
  removeLinksIn(join(oc, 'commands'), opencodeCommandLinks(), commandLinkName);
}

function removeAgyAgents() {
  const dir = agyAgentsDir(homeDir());
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const path = join(dir, name);
    let st = null;
    try { st = lstatSync(path); } catch { continue; }
    let current: string | null = null;
    try { if (st.isFile() && !st.isSymbolicLink()) current = readFileSync(path, 'utf8'); } catch {}
    if (current === null || !current.includes(AGY_AGENTS_GENERATED_LINE)) { say('skip', path); continue; }
    if (dryMode) { say('would remove', path); continue; }
    try {
      unlinkSync(path);
      say('removed', path);
    } catch (e) {
      failRemove('remove', path, e);
    }
  }
}

function removeAgyHooks() {
  const file = agyHooksFile(homeDir());
  const hooks = tryJson(file);
  if (!isRecord(hooks) || !Object.hasOwn(hooks, AGY_HOOK_KEY)) return;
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
  removeLink(join(homeDir(), '.claude', 'CLAUDE.md'), target);
  removeLink(join(homeDir(), '.gemini', 'GEMINI.md'), target);
}

function removeSheet(path: string): boolean {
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
  if (!isRecord(obj)) return;
  const instructions = Array.isArray(obj.instructions) ? obj.instructions : null;
  if (!instructions || !instructions.includes(sheet)) return;
  if (dryMode) return say('would remove', `${file} ${sheet}`);
  const next = instructions.filter((p: unknown) => p !== sheet);
  if (next.length) obj.instructions = next;
  else delete obj.instructions;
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
  for (const home of orcaClaudeProfileHomes()) removeLink(join(home, 'pstack-models.md'), orcaProfileSheetTarget());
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
  const claudeDir = cfg('paths.claude_config_dir') || join(homeDir(), '.claude');
  const installed = tryJson(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const installedPlugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : null;
  const pstackEntries = installedPlugins ? installedPlugins['pstack@pstack-claude'] : null;
  if (Array.isArray(pstackEntries) && pstackEntries.length) {
    const userEntry = pstackEntries.find((x: unknown) => isRecord(x) && x.scope === 'user');
    const first = pstackEntries[0];
    const ver = (isRecord(userEntry) && userEntry.version) || (isRecord(first) && first.version) || '';
    say('kept', ver ? `pstack plugin (claude): pstack@pstack-claude ${ver}` : 'pstack plugin (claude): pstack@pstack-claude');
  }
  const mkts = tryJson(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  if (isRecord(mkts) && mkts['pstack-claude']) {
    say('kept', 'pstack marketplace (claude): pstack-claude');
  }
  const agyPstack = join(homeDir(), '.gemini', 'config', 'plugins', 'pstack');
  if (existsSync(agyPstack)) {
    say('kept', `pstack plugin (agy): ${agyPstack}`);
  }
  const ocFile = opencodeJson();
  const ocCfg = tryJson(ocFile);
  const ocPstack = isRecord(ocCfg) && Array.isArray(ocCfg.plugins)
    ? ocCfg.plugins.filter((x: unknown) => typeof x === 'string' && PSTACK_OC_PLUGIN_RE.test(x))
    : [];
  for (const entry of ocPstack) {
    say('kept', `pstack plugin (opencode): ${ocFile} ${entry}`);
  }
}

function reportKeptBots() {
  const state = soulStateFile();
  if (existsSync(state)) {
    say('kept', `bot soul state: ${state}`);
  }
  for (const entry of discoverManagedBots(orcaBotsDir())) {
    if (entry.kind !== 'template') continue;
    const soul = join(entry.dir, 'SOUL.md');
    if (existsSync(soul)) say('kept', `bot SOUL.md (with bank block): ${soul}`);
    for (const skill of BOT_SHARED_SKILLS) {
      const skillDir = join(entry.dir, 'skills', skill);
      if (existsSync(skillDir)) say('kept', `bot skill: ${skillDir}`);
    }
  }
}

function removeEmptyConfigDir() {
  if (dryMode || !existsSync(cfgDir())) return;
  try {
    const lockDir = setupLockDir();
    if (existsSync(lockDir) && readdirSync(lockDir).length === 0) rmdirSync(lockDir);
  } catch {}
  try {
    if (readdirSync(cfgDir()).length === 0) rmdirSync(cfgDir());
  } catch {}
}

function removePlugin() {
  let pluginFail = 0;
  const claude = (...a: string[]) => spawnSync('claude', a, { encoding: 'utf8' });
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
  const pCmds: string[][] = [];
  if (/luna-bank@luna-bank/.test(list.stdout || '')) pCmds.push(['plugin', 'uninstall', 'luna-bank@luna-bank']);
  if (/\bluna-bank\b/.test(mkts.stdout || '')) pCmds.push(['plugin', 'marketplace', 'remove', 'luna-bank']);
  for (const c of pCmds) {
    if (dryMode) { say('would run', `claude ${c.join(' ')}`); continue; }
    const r = spawnSync('claude', c, { stdio: 'inherit' });
    if (r.error || r.status !== 0) { console.error(`bank uninstall: claude ${c.join(' ')} failed`); pluginFail++; }
  }
  return { failed: pluginFail, confirmed: pluginFail === 0 };
}

export function uninstall(args: string[] = []): number {
  const extra = args.filter(a => a !== '--dry');
  if (extra.length) { console.error(usageError('uninstall', `bank: uninstall: unknown argument ${extra[0]}`)); return 2; }
  dryMode = args.includes('--dry');
  failures = 0;
  removeLink(join(homeDir(), '.local', 'bin', 'bank'), [join(ROOT, 'bin', 'bank.ts'), join(ROOT, 'bin', 'bank.mjs')]);
  removeLink(join(cfgDir(), 'framework'), ROOT);
  const bankTarget = existsSync(bankDir()) ? realpathSync(bankDir()) : resolve(bankDir());
  removeLink(join(cfgDir(), 'bank'), bankTarget);
  removeGlobalInstructionLinks();
  removeClaudeLinks();
  removePstackSheets();
  removeLink(join(homeDir(), '.agents', 'playbooks', 'bank.md'), join(ROOT, 'prompts', 'pstack', 'bank.md'));
  removeLink(join(homeDir(), '.agents', 'playbooks', 'orca.md'), join(ROOT, 'prompts', 'pstack', 'orca.md'));
  removeOpencodeLinks();
  removeAgyHooks();
  removeSkillLinks(join(homeDir(), '.gemini', 'config', 'skills'));
  removeAgyAgents();
  const { failed, confirmed } = removePlugin();
  failures += failed;
  if (confirmed) removePluginSource();
  removeEmptyConfigDir();
  reportKeptPstack();
  reportKeptBots();
  return failures ? 1 : 0;
}
