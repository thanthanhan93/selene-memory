import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverManagedBots, orcaBotsDir, renderBotSoul } from '../../entity/bot.mjs';

/**
 * @typedef {{
 *   dry: boolean,
 *   say: (st: string, p: string, t?: string) => void,
 *   section: (title: string) => void,
 *   addConflict: () => void,
 * }} BotSetupCtx
 */

/** @param {string} soulPath @param {string} content @param {BotSetupCtx} ctx */
function syncSoul(soulPath, content, ctx) {
  const st = lstatSync(soulPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) { ctx.addConflict(); return ctx.say('conflict', soulPath); }
    if (readFileSync(soulPath, 'utf8') === content) return ctx.say('ok', soulPath);
    if (ctx.dry) return ctx.say('would update', soulPath);
    writeFileSync(soulPath, content);
    return ctx.say('updated', soulPath);
  }
  if (ctx.dry) return ctx.say('would create', soulPath);
  writeFileSync(soulPath, content);
  ctx.say('created', soulPath);
}

/** @param {BotSetupCtx} ctx */
export function botsStep(ctx) {
  const bots = discoverManagedBots(orcaBotsDir());
  if (!bots.length) return;
  ctx.section('Orca bots');
  for (const entry of bots) {
    if (entry.kind === 'invalid') {
      ctx.addConflict();
      ctx.say('conflict', entry.configPath, entry.error);
      continue;
    }
    syncSoul(join(entry.dir, 'SOUL.md'), renderBotSoul(entry.config), ctx);
  }
}
