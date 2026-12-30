// Setup bots step: installs managed Orca bots, syncs their generated souls and shared skills.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CFG } from '../../infra/roots.ts';
import { isRecord, tryJson } from '../../infra/util.ts';
import { BOT_SHARED_SKILLS, botSharedSkillDir, discoverManagedBots, orcaBotsDir, renderBotSoul } from '../../entity/bot.ts';

type BotSetupCtx = {
  dry: boolean;
  say: (st: string, p: string, t?: string) => void;
  section: (title: string) => void;
  addConflict: () => void;
};

export const soulStateFile = () => join(CFG, 'bot-souls.json');

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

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

function checkDirComponent(dirPath: string, ctx: BotSetupCtx): boolean {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    ctx.addConflict();
    ctx.say('conflict', dirPath);
    return false;
  }
  return true;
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

function syncSkillFile(srcPath: string, destPath: string, hashes: Record<string, string>, ctx: BotSetupCtx): boolean {
  const key = resolve(destPath);
  const content = readFileSync(srcPath);
  const mode = lstatSync(srcPath).mode & 0o777;
  const newHash = sha256(content);
  const st = lstatSync(destPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) { ctx.addConflict(); ctx.say('conflict', destPath); return false; }
    const current = readFileSync(destPath);
    const modeMatches = (st.mode & 0o777) === mode;
    if (current.equals(content)) {
      if (!modeMatches) {
        if (ctx.dry) { ctx.say('would update', destPath); return false; }
        chmodSync(destPath, mode);
        hashes[key] = newHash;
        ctx.say('updated', destPath);
        return true;
      }
      ctx.say('ok', destPath);
      if (!ctx.dry && hashes[key] !== newHash) { hashes[key] = newHash; return true; }
      return false;
    }
    const recorded = hashes[key];
    const unchanged = Boolean(recorded && sha256(current) === recorded);
    if (!unchanged) { ctx.addConflict(); ctx.say('conflict', destPath); return false; }
    if (ctx.dry) { ctx.say('would update', destPath); return false; }
    writeFileSync(destPath, content);
    chmodSync(destPath, mode);
    hashes[key] = newHash;
    ctx.say('updated', destPath);
    return true;
  }
  if (ctx.dry) { ctx.say('would create', destPath); return false; }
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, content, { mode });
  chmodSync(destPath, mode);
  hashes[key] = newHash;
  ctx.say('created', destPath);
  return true;
}

function syncBotSkill(botDir: string, skill: string, hashes: Record<string, string>, ctx: BotSetupCtx): boolean {
  const skillsDir = join(botDir, 'skills');
  const destDir = join(skillsDir, skill);
  if (!checkDirComponent(skillsDir, ctx) || !checkDirComponent(destDir, ctx)) return false;
  const srcDir = botSharedSkillDir(skill);
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  let dirty = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (syncSkillFile(join(srcDir, entry.name), join(destDir, entry.name), hashes, ctx)) dirty = true;
  }
  return dirty;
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
    for (const skill of BOT_SHARED_SKILLS) {
      if (syncBotSkill(entry.dir, skill, hashes, ctx)) dirty = true;
    }
  }
  if (dirty && !ctx.dry) writeSoulHashes(hashes);
}
