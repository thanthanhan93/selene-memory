import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cfg } from '../infra/config.mjs';
import { parse } from '../infra/frontmatter.mjs';
import { HOME, ROOT } from '../infra/roots.mjs';

export const BOTS = [
  { name: 'reviewer', title: 'Reviewer', behaviour: 'prompts/agents/reviewer.md' },
];

export const BOT_TEMPLATE = 'prompts/bots/bot.md';
export const BOT_CONFIG_FILE = 'bank-bot.json';

export const orcaBotsDir = () => cfg('paths.orca_bots_dir') || join(HOME, '.orca', 'bots');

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
