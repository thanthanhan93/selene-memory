import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { cfg } from '../infra/config.mjs';
import { bodyOf, parse } from '../infra/frontmatter.mjs';
import { HOME, ROOT } from '../infra/roots.mjs';

export const BOTS = [
  { name: 'reviewer', title: 'Reviewer', behaviour: 'prompts/agents/reviewer.md' },
];

export const BOT_TEMPLATE = 'prompts/bots/bot.md';
export const BOT_CONFIG_FILE = 'bank-bot.json';

export const orcaUserDataPath = () => process.env.ORCA_USER_DATA_PATH || '';

/** @param {string} [home] */
export const orcaBotsDir = (home = HOME) => {
  const configured = cfg('paths.orca_bots_dir');
  if (configured) return configured;
  const data = orcaUserDataPath();
  const bots = data ? join(data, 'bots') : '';
  return bots && existsSync(bots) ? bots : join(home, '.orca', 'bots');
};

/** @param {string} [home] */
export const orcaClaudeProfilesDir = (home = HOME) => {
  const data = orcaUserDataPath();
  const profiles = data ? join(data, 'claude-profiles') : '';
  return profiles && existsSync(profiles) ? profiles : join(home, 'Library', 'Application Support', 'orca', 'claude-profiles');
};

/** @param {unknown} repos @returns {string[]} */
function validateRepos(repos) {
  if (!Array.isArray(repos) || !repos.length) throw new Error(`${BOT_CONFIG_FILE}: repos must be a non-empty array of non-empty strings`);
  const out = [];
  for (const r of repos) {
    if (typeof r !== 'string' || !r.trim()) throw new Error(`${BOT_CONFIG_FILE}: repos must be a non-empty array of non-empty strings`);
    out.push(r.trim());
  }
  return out;
}

/**
 * @typedef {{ slug: string, name: string, repos: string[], preset: string | null }} BotConfig
 * @param {string} botDir
 * @returns {BotConfig | null}
 */
export function readBotConfig(botDir) {
  const file = join(botDir, BOT_CONFIG_FILE);
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`invalid ${BOT_CONFIG_FILE}: ${/** @type {Error} */ (e).message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`invalid ${BOT_CONFIG_FILE}: expected a JSON object`);
  }
  const slug = basename(resolve(botDir));
  if (raw.name !== undefined && typeof raw.name !== 'string') {
    throw new Error(`${BOT_CONFIG_FILE}: name must be a string`);
  }
  if (raw.preset !== undefined && typeof raw.preset !== 'string') {
    throw new Error(`${BOT_CONFIG_FILE}: preset must be a string`);
  }
  const name = raw.name && raw.name.trim() ? raw.name.trim() : slug;
  const repos = validateRepos(raw.repos);
  const preset = raw.preset && raw.preset.trim() ? raw.preset.trim() : null;
  return { slug, name, repos, preset };
}

/** @param {string[]} repos */
function formatRepos(repos) {
  return repos.length === 1
    ? `Repo: \`${repos[0]}\`.`
    : `Repos:\n${repos.map(r => `- \`${r}\``).join('\n')}`;
}

/** @param {string | null} preset */
function presetLine(preset) {
  const refs = '(Read `prompts/protocol/dispatch.md` and `prompts/pstack/models.md` for CLI and model choices).';
  return preset
    ? `Preset: \`${preset}\` is the standing choice; any other preset needs the owner before each lead ${refs}`
    : `Preset: none yet. Propose a preset with a reason and wait for the owner before each lead ${refs}`;
}

/** @param {{ name: string, repos: string[], preset?: string | null }} config */
export function renderBotSoul({ name, repos, preset = null }) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('bot name must be a non-empty string');
  if (preset != null && (typeof preset !== 'string' || !preset.trim())) throw new Error('bot preset must be a non-empty string');
  const cleanRepos = validateRepos(repos);
  const cleanPreset = preset == null ? null : preset.trim();
  const raw = readFileSync(join(ROOT, BOT_TEMPLATE), 'utf8');
  const body = bodyOf(raw).trim()
    .replaceAll('{{NAME}}', name.trim())
    .replaceAll('{{REPOS}}', formatRepos(cleanRepos))
    .replaceAll('{{PRESET_LINE}}', presetLine(cleanPreset))
    .replaceAll('{{PRESET}}', cleanPreset ?? '<preset settled with the owner>');
  return `${body}\n`;
}

/**
 * @typedef {(
 *   | { kind: 'template', slug: string, dir: string, config: BotConfig }
 *   | { kind: 'invalid', slug: string, dir: string, configPath: string, error: string }
 * )} ManagedBot
 * @param {string} [botsRoot]
 * @returns {ManagedBot[]}
 */
export function discoverManagedBots(botsRoot = orcaBotsDir()) {
  if (!existsSync(botsRoot)) return [];
  /** @type {ManagedBot[]} */
  const out = [];
  const entries = readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const dir = join(botsRoot, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = statSync(dir).isDirectory(); } catch {}
    }
    if (!isDir) continue;
    const configPath = join(dir, BOT_CONFIG_FILE);
    try {
      const config = readBotConfig(dir);
      if (config) out.push({ kind: 'template', slug: entry.name, dir, config });
    } catch (e) {
      out.push({ kind: 'invalid', slug: entry.name, dir, configPath, error: /** @type {Error} */ (e).message });
    }
  }
  return out;
}

/** @param {string} relPath @returns {string[] | null} */
function readContextList(relPath) {
  const file = join(ROOT, relPath);
  if (!existsSync(file)) return null;
  const { fm } = parse(readFileSync(file, 'utf8'));
  if (!fm || !Object.hasOwn(fm, 'context')) return null;
  if (Array.isArray(fm.context)) return fm.context.map((/** @type {unknown} */ s) => String(s).trim()).filter(Boolean);
  if (typeof fm.context === 'string') return fm.context.split(',').map(s => s.trim()).filter(Boolean);
  return null;
}

/** @param {string} role @returns {string[] | null} */
export function botContext(role) {
  if (role === 'bot') return readContextList(BOT_TEMPLATE);
  const bot = BOTS.find(b => b.name === role);
  return bot ? readContextList(bot.behaviour) : null;
}
