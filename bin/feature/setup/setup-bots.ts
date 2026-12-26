// Setup bots step: installs managed Orca bots and syncs their generated souls.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CFG } from '../../infra/roots.ts';
import { isRecord, tryJson } from '../../infra/util.ts';
import { discoverManagedBots, orcaBotsDir, renderBotSoul } from '../../entity/bot.ts';

type BotSetupCtx = {
  dry: boolean;
  say: (st: string, p: string, t?: string) => void;
  section: (title: string) => void;
  addConflict: () => void;
};

export const soulStateFile = () => join(CFG, 'bot-souls.json');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function readSoulHashes(): Record<string, string> {
  const data = tryJson(soulStateFile());
  if (!isRecord(data)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function writeSoulHashes(hashes: Record<string, string>) {
  mkdirSync(CFG, { recursive: true });
  writeFileSync(soulStateFile(), JSON.stringify(hashes, null, 2) + '\n');
}

function syncSoul(soulPath: string, content: string, legacyContent: string, hashes: Record<string, string>, ctx: BotSetupCtx): boolean {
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

export function botsStep(ctx: BotSetupCtx) {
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
