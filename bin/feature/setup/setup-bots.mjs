// Setup bots step: installs managed Orca bots and syncs their generated souls.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CFG } from '../../infra/roots.mjs';
import { tryJson } from '../../infra/util.mjs';
import { discoverManagedBots, orcaBotsDir, renderBotSoul } from '../../entity/bot.mjs';

/**
 * @typedef {{
 *   dry: boolean,
 *   say: (st: string, p: string, t?: string) => void,
 *   section: (title: string) => void,
 *   addConflict: () => void,
 * }} BotSetupCtx
 */

export const soulStateFile = () => join(CFG, 'bot-souls.json');

/** @param {string} text */
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

/** @returns {Record<string, string>} */
function readSoulHashes() {
  const data = tryJson(soulStateFile());
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** @param {Record<string, string>} hashes */
function writeSoulHashes(hashes) {
  mkdirSync(CFG, { recursive: true });
  writeFileSync(soulStateFile(), JSON.stringify(hashes, null, 2) + '\n');
}

/** @param {string} soulPath @param {string} content @param {string} legacyContent @param {Record<string, string>} hashes @param {BotSetupCtx} ctx @returns {boolean} */
function syncSoul(soulPath, content, legacyContent, hashes, ctx) {
  const key = resolve(soulPath);
  const newHash = sha256(content);
  const st = lstatSync(soulPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) { ctx.addConflict(); ctx.say('conflict', soulPath); return false; }
    const current = readFileSync(soulPath, 'utf8');
    if (current === content) {
      ctx.say('ok', soulPath);
      if (!ctx.dry && hashes[key] !== newHash) { hashes[key] = newHash; return true; }
      return false;
    }
    const recorded = hashes[key];
    const unchanged = recorded ? sha256(current) === recorded : current === legacyContent;
    if (!unchanged) { ctx.addConflict(); ctx.say('conflict', soulPath); return false; }
    if (ctx.dry) { ctx.say('would update', soulPath); return false; }
    writeFileSync(soulPath, content);
    hashes[key] = newHash;
    ctx.say('updated', soulPath);
    return true;
  }
  if (ctx.dry) { ctx.say('would create', soulPath); return false; }
  writeFileSync(soulPath, content);
  hashes[key] = newHash;
  ctx.say('created', soulPath);
  return true;
}

/** @param {BotSetupCtx} ctx */
export function botsStep(ctx) {
  const bots = discoverManagedBots(orcaBotsDir());
  if (!bots.length) return;
  ctx.section('Orca bots');
  const hashes = readSoulHashes();
  let dirty = false;
  for (const entry of bots) {
    if (entry.kind === 'invalid') {
      ctx.addConflict();
      ctx.say('conflict', entry.configPath, entry.error);
      continue;
    }
    const content = renderBotSoul(entry.config);
    const legacyContent = renderBotSoul(entry.config, { legacy: true });
    if (syncSoul(join(entry.dir, 'SOUL.md'), content, legacyContent, hashes, ctx)) dirty = true;
  }
  if (dirty && !ctx.dry) writeSoulHashes(hashes);
}
