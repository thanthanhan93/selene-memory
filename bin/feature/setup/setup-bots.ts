// Setup bots step: installs managed Orca bots, syncs their generated souls and shared skills.
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { cfgDir } from '../../infra/roots.ts';
import { isRecord, tryJson } from '../../infra/util.ts';
import { BOT_SHARED_SKILLS, botSharedSkillDir, discoverManagedBots, orcaBotsDir, parseSoulBlock, renderBotSoul } from '../../entity/bot.ts';

type BotSetupCtx = {
  dry: boolean;
  say: (st: string, p: string, t?: string) => void;
  section: (title: string) => void;
  addConflict: () => void;
};

type SoulStateEntry = string | { hash: string; block: string };

export const soulStateFile = () => join(cfgDir(), 'bot-souls.json');

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const isBlockEntry = (entry: SoulStateEntry | undefined): entry is { hash: string; block: string } =>
  typeof entry === 'object' && entry !== null;

const sameBlockState = (entry: SoulStateEntry | undefined, hash: string, block: string): boolean =>
  isBlockEntry(entry) && entry.hash === hash && entry.block === block;

function readSoulState(): Record<string, SoulStateEntry> {
  const data = tryJson(soulStateFile());
  if (!isRecord(data)) return {};
  const out: Record<string, SoulStateEntry> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') out[k] = v;
    else if (isRecord(v) && typeof v.hash === 'string' && typeof v.block === 'string') {
      out[k] = { hash: v.hash, block: v.block };
    }
  }
  return out;
}

function writeSoulState(state: Record<string, SoulStateEntry>) {
  mkdirSync(cfgDir(), { recursive: true });
  writeFileSync(soulStateFile(), JSON.stringify(state, null, 2) + '\n');
}

function diffLines(before: string, after: string): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push(`- ${a[i++]}`); }
    else { out.push(`+ ${b[j++]}`); }
  }
  while (i < m) out.push(`- ${a[i++]}`);
  while (j < n) out.push(`+ ${b[j++]}`);
  return out;
}

function printDiff(before: string, after: string) {
  for (const line of diffLines(before, after)) console.log(`  ${line}`);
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

function syncSoul(
  soulPath: string,
  content: string,
  legacyContent: string,
  preBlockContent: string,
  state: Record<string, SoulStateEntry>,
  ctx: BotSetupCtx,
): boolean {
  const key = resolve(soulPath);
  const newParsed = parseSoulBlock(content);
  if (newParsed.kind !== 'ok') {
    ctx.addConflict();
    ctx.say('conflict', soulPath, newParsed.kind === 'none' ? 'missing bank markers in template' : newParsed.reason);
    return false;
  }
  const newBlock = newParsed.block;
  const newBlockHash = sha256(newBlock);
  const st = lstatSync(soulPath, { throwIfNoEntry: false });
  if (!st) {
    if (ctx.dry) { ctx.say('would create', soulPath); return false; }
    writeFileSync(soulPath, content);
    state[key] = { hash: newBlockHash, block: newBlock };
    ctx.say('created', soulPath);
    return true;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    ctx.addConflict();
    ctx.say('conflict', soulPath);
    return false;
  }
  const current = readFileSync(soulPath, 'utf8');
  const parsed = parseSoulBlock(current);
  if (parsed.kind === 'invalid') {
    ctx.addConflict();
    ctx.say('conflict', soulPath, parsed.reason);
    return false;
  }
  const recorded = state[key];
  if (parsed.kind === 'none') {
    const unchanged =
      (typeof recorded === 'string' && sha256(current) === recorded) ||
      current === legacyContent ||
      current === preBlockContent;
    if (!unchanged) {
      ctx.addConflict();
      ctx.say('conflict', soulPath, 'edited SOUL.md without bank markers');
      return false;
    }
    if (ctx.dry) {
      ctx.say('would update', soulPath);
      printDiff(current, content);
      return false;
    }
    writeFileSync(soulPath, content);
    state[key] = { hash: newBlockHash, block: newBlock };
    ctx.say('updated', soulPath);
    return true;
  }
  if (parsed.block === newBlock) {
    ctx.say('ok', soulPath);
    if (!ctx.dry && !sameBlockState(recorded, newBlockHash, newBlock)) {
      state[key] = { hash: newBlockHash, block: newBlock };
      return true;
    }
    return false;
  }
  if (isBlockEntry(recorded) && sha256(parsed.block) === recorded.hash) {
    if (ctx.dry) {
      ctx.say('would update', soulPath);
      printDiff(parsed.block, newBlock);
      return false;
    }
    writeFileSync(soulPath, parsed.before + newBlock + parsed.after);
    state[key] = { hash: newBlockHash, block: newBlock };
    ctx.say('updated', soulPath);
    return true;
  }
  ctx.addConflict();
  if (isBlockEntry(recorded)) {
    ctx.say('conflict', soulPath, 'shared block was hand-edited');
    printDiff(recorded.block, parsed.block);
  } else {
    ctx.say('conflict', soulPath, 'shared block has no recorded baseline');
  }
  return false;
}

function syncSkillFile(srcPath: string, destPath: string, state: Record<string, SoulStateEntry>, ctx: BotSetupCtx): boolean {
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
        state[key] = newHash;
        ctx.say('updated', destPath);
        return true;
      }
      ctx.say('ok', destPath);
      if (!ctx.dry && state[key] !== newHash) { state[key] = newHash; return true; }
      return false;
    }
    const recorded = state[key];
    const unchanged = typeof recorded === 'string' && sha256(current) === recorded;
    if (!unchanged) { ctx.addConflict(); ctx.say('conflict', destPath); return false; }
    if (ctx.dry) { ctx.say('would update', destPath); return false; }
    writeFileSync(destPath, content);
    chmodSync(destPath, mode);
    state[key] = newHash;
    ctx.say('updated', destPath);
    return true;
  }
  if (ctx.dry) { ctx.say('would create', destPath); return false; }
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, content, { mode });
  chmodSync(destPath, mode);
  state[key] = newHash;
  ctx.say('created', destPath);
  return true;
}

function syncBotSkill(botDir: string, skill: string, state: Record<string, SoulStateEntry>, ctx: BotSetupCtx): boolean {
  const skillsDir = join(botDir, 'skills');
  const destDir = join(skillsDir, skill);
  if (!checkDirComponent(skillsDir, ctx) || !checkDirComponent(destDir, ctx)) return false;
  const srcDir = botSharedSkillDir(skill);
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  let dirty = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (syncSkillFile(join(srcDir, entry.name), join(destDir, entry.name), state, ctx)) dirty = true;
  }
  return dirty;
}

export function botsStep(ctx: BotSetupCtx) {
  const bots = discoverManagedBots(orcaBotsDir());
  if (!bots.length) return;
  ctx.section('Orca bots');
  const state = readSoulState();
  let dirty = false;
  for (const entry of bots) {
    if (entry.kind === 'invalid') {
      ctx.addConflict();
      ctx.say('conflict', entry.configPath, entry.error);
      continue;
    }
    const content = renderBotSoul(entry.config);
    const legacyContent = renderBotSoul(entry.config, { legacy: true });
    const preBlockContent = renderBotSoul(entry.config, { preBlock: true });
    if (syncSoul(join(entry.dir, 'SOUL.md'), content, legacyContent, preBlockContent, state, ctx)) dirty = true;
    for (const skill of BOT_SHARED_SKILLS) {
      if (syncBotSkill(entry.dir, skill, state, ctx)) dirty = true;
    }
  }
  if (dirty && !ctx.dry) writeSoulState(state);
}
