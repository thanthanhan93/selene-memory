import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { snapshotTree } from '../../testkit.ts';
import { bodyOf } from '../../infra/frontmatter.ts';
import { BOT_SOUL_GENERATED_LINE } from '../../entity/bot.ts';
import { BASE, ROOT_DIR, claudeBin, run, seedPinnedPstack, tmp } from './setup-helpers.ts';

const TEMPLATE = bodyOf(readFileSync(join(ROOT_DIR, 'prompts', 'bots', 'bot.md'), 'utf8')).trim();
const PRESET_REFS = '(Read `prompts/protocol/dispatch.md` and `prompts/pstack/models.md` for CLI and model choices).';

function expectedSoul({ name, repos, preset = null }: { name: string; repos: string[]; preset?: string | null }, { legacy = false }: { legacy?: boolean } = {}) {
  const reposBlock = repos.length === 1
    ? `Repo: \`${repos[0]}\`.`
    : `Repos:\n${repos.map(r => `- \`${r}\``).join('\n')}`;
  const presetLine = preset
    ? `Preset: \`${preset}\` is the standing choice; any other preset needs the owner before each lead ${PRESET_REFS}`
    : `Preset: none yet. Propose a preset with a reason and wait for the owner before each lead ${PRESET_REFS}`;
  const body = `${TEMPLATE
    .replaceAll('{{NAME}}', name)
    .replaceAll('{{REPOS}}', reposBlock)
    .replaceAll('{{PRESET_LINE}}', presetLine)
    .replaceAll('{{PRESET}}', preset ?? '<preset settled with the owner>')}\n`;
  return legacy ? body : `${BOT_SOUL_GENERATED_LINE}\n\n${body}`;
}

function prepareHome() {
  const home = tmp('bots-home-');
  seedPinnedPstack(home);
  return home;
}

function seedBot(home: string, slug: string, config?: object | string) {
  const dir = join(home, '.orca', 'bots', slug);
  mkdirSync(dir, { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(dir, 'bank-bot.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  return dir;
}

const setupEnv = (home: string, extra: Record<string, string> = {}) => ({ HOME: home, PATH: [claudeBin(), BASE].join(':'), MEMORY_BANK: join(home, 'bank'), ...extra });

test('bank setup renders SOUL.md for every bot with a valid bank-bot.json, with and without preset, one and several repos', () => {
  const home = prepareHome();
  const cases = [
    { slug: 'solo', config: { name: 'Solo Bot', repos: ['/repos/one'] } },
    { slug: 'solo-preset', config: { name: 'Solo Preset', repos: ['/repos/one'], preset: 'cheap' } },
    { slug: 'multi', config: { name: 'Multi Bot', repos: ['/repos/a', '/repos/b'] } },
    { slug: 'multi-preset', config: { name: 'Multi Preset', repos: ['/repos/a', '/repos/b'], preset: 'cheap' } },
  ];
  for (const { slug, config } of cases) seedBot(home, slug, config);
  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const { slug, config } of cases) {
    assert.equal(readFileSync(join(home, '.orca', 'bots', slug, 'SOUL.md'), 'utf8'), expectedSoul(config), slug);
  }
});

test('bank setup leaves bots without bank-bot.json and every bot MEMORY.md and memory untouched', () => {
  const home = prepareHome();
  const plain = seedBot(home, 'plain');
  writeFileSync(join(plain, 'SOUL.md'), '# hand kept\n\nbytes  \n');
  writeFileSync(join(plain, 'MEMORY.md'), 'plain memory file\n');
  mkdirSync(join(plain, 'memory'), { recursive: true });
  writeFileSync(join(plain, 'memory', 'topic.md'), 'plain memory topic\n');
  const managed = seedBot(home, 'managed', { repos: ['/repos/one'] });
  writeFileSync(join(managed, 'MEMORY.md'), 'managed memory file\n');
  mkdirSync(join(managed, 'memory'), { recursive: true });
  writeFileSync(join(managed, 'memory', 'topic.md'), 'managed memory topic\n');

  const plainSoul = readFileSync(join(plain, 'SOUL.md'));
  const plainMemory = readFileSync(join(plain, 'MEMORY.md'));
  const plainTree = snapshotTree(join(plain, 'memory'));
  const managedMemory = readFileSync(join(managed, 'MEMORY.md'));
  const managedTree = snapshotTree(join(managed, 'memory'));

  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(managed, 'SOUL.md')));
  assert.deepEqual(readFileSync(join(plain, 'SOUL.md')), plainSoul);
  assert.deepEqual(readFileSync(join(plain, 'MEMORY.md')), plainMemory);
  assert.deepEqual(snapshotTree(join(plain, 'memory')), plainTree);
  assert.deepEqual(readFileSync(join(managed, 'MEMORY.md')), managedMemory);
  assert.deepEqual(snapshotTree(join(managed, 'memory')), managedTree);
  assert.equal(existsSync(join(home, 'bank', 'work', 'global', 'bots')), false);
});

test("bank setup ignores a bot folder holding only Orca's bot.json and leaves it untouched", () => {
  const home = prepareHome();
  const plain = join(home, '.orca', 'bots', 'plain');
  const hand = join(home, '.orca', 'bots', 'hand');
  mkdirSync(plain, { recursive: true });
  mkdirSync(hand, { recursive: true });
  writeFileSync(join(plain, 'bot.json'), JSON.stringify({ name: 'Plain Bot', repos: ['/repos/one'] }));
  writeFileSync(join(hand, 'bot.json'), JSON.stringify({ name: 'Hand Bot', repos: ['/repos/one'] }));
  writeFileSync(join(hand, 'SOUL.md'), '# hand kept\n\nbytes  \n');
  const managed = seedBot(home, 'demo', { repos: ['/repos/one'] });
  const plainBefore = snapshotTree(plain);
  const handBefore = snapshotTree(hand);

  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(join(plain, 'SOUL.md')), false);
  assert.deepEqual(snapshotTree(plain), plainBefore);
  assert.deepEqual(snapshotTree(hand), handBefore);
  assert.ok(existsSync(join(managed, 'SOUL.md')));
});

test('bank setup --dry lists created and updated SOUL.md files and writes nothing', () => {
  const home = prepareHome();
  const fresh = seedBot(home, 'fresh', { repos: ['/repos/one'] });
  const stale = seedBot(home, 'stale', { repos: ['/repos/two'] });
  const legacySoul = expectedSoul({ name: 'stale', repos: ['/repos/two'] }, { legacy: true });
  writeFileSync(join(stale, 'SOUL.md'), legacySoul);
  const before = snapshotTree(home);
  const r = run(setupEnv(home), 'setup', '--dry');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^would create ~\/\.orca\/bots\/fresh\/SOUL\.md$/m);
  assert.match(r.stdout, /^would update ~\/\.orca\/bots\/stale\/SOUL\.md$/m);
  assert.deepEqual(snapshotTree(home), before);
  assert.equal(existsSync(join(fresh, 'SOUL.md')), false);
  assert.equal(readFileSync(join(stale, 'SOUL.md'), 'utf8'), legacySoul);
});

test('bank setup rerun changes nothing and keeps each SOUL.md ok', () => {
  const home = prepareHome();
  const dir = seedBot(home, 'demo', { repos: ['/repos/one'], preset: 'cheap' });
  const env = setupEnv(home);
  const first = run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const soul = readFileSync(join(dir, 'SOUL.md'), 'utf8');
  const before = snapshotTree(home);
  const second = run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /^ok ~\/\.orca\/bots\/demo\/SOUL\.md$/m);
  assert.doesNotMatch(second.stdout, /^(created|updated) .*SOUL\.md$/m);
  assert.deepEqual(snapshotTree(home), before);
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8'), soul);
});

test('bank setup reports an invalid bank-bot.json as a conflict and leaves its folder as it is', () => {
  const home = prepareHome();
  const dir = seedBot(home, 'broken', '{not json');
  const before = snapshotTree(dir);
  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/broken\/bank-bot\.json /m);
  assert.equal(existsSync(join(dir, 'SOUL.md')), false);
  assert.deepEqual(snapshotTree(dir), before);
});

test('bank setup reports a SOUL.md that is a link or a folder as a conflict and leaves it as it is', () => {
  const home = prepareHome();
  const linked = seedBot(home, 'linked', { repos: ['/repos/one'] });
  const target = join(tmp('soul-target-'), 'existing.md');
  writeFileSync(target, 'existing soul\n');
  symlinkSync(target, join(linked, 'SOUL.md'));
  const folder = seedBot(home, 'folder', { repos: ['/repos/two'] });
  mkdirSync(join(folder, 'SOUL.md'));
  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/linked\/SOUL\.md$/m);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/folder\/SOUL\.md$/m);
  assert.equal(readlinkSync(join(linked, 'SOUL.md')), target);
  assert.equal(readFileSync(target, 'utf8'), 'existing soul\n');
  assert.ok(lstatSync(join(folder, 'SOUL.md')).isDirectory());
  assert.deepEqual(readdirSync(join(folder, 'SOUL.md')), []);
});

test('bank setup reports a hard-linked SOUL.md as a conflict and leaves both links byte-identical', () => {
  const home = prepareHome();
  const dir = seedBot(home, 'hard', { repos: ['/repos/one'] });
  const target = join(tmp('soul-hard-target-'), 'shared.md');
  writeFileSync(target, 'shared soul\n');
  linkSync(target, join(dir, 'SOUL.md'));
  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/hard\/SOUL\.md$/m);
  assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8'), 'shared soul\n');
  assert.equal(readFileSync(target, 'utf8'), 'shared soul\n');
  assert.equal(lstatSync(target).nlink, 2);
});

test('bank setup reports a dangling bank-bot.json symlink as a conflict and leaves the link as it is', () => {
  const home = prepareHome();
  const dir = seedBot(home, 'dangling');
  const missing = join(tmp('missing-config-'), 'gone.json');
  symlinkSync(missing, join(dir, 'bank-bot.json'));
  const before = snapshotTree(dir);
  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/dangling\/bank-bot\.json /m);
  assert.equal(readlinkSync(join(dir, 'bank-bot.json')), missing);
  assert.equal(existsSync(join(dir, 'SOUL.md')), false);
  assert.deepEqual(snapshotTree(dir), before);
});

test('bank setup reads bots and Claude profiles from ORCA_USER_DATA_PATH, reruns cleanly, and uninstall removes the profile link', () => {
  const home = prepareHome();
  const data = tmp('orca-data-');
  const botDir = join(data, 'bots', 'remote');
  mkdirSync(botDir, { recursive: true });
  const config = { name: 'Remote Bot', repos: ['/repos/one'], preset: 'cheap' };
  writeFileSync(join(botDir, 'bank-bot.json'), JSON.stringify(config));
  const profileHome = join(data, 'claude-profiles', 'work', 'home');
  mkdirSync(profileHome, { recursive: true });
  const env = setupEnv(home, { ORCA_USER_DATA_PATH: data });

  const first = run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(readFileSync(join(botDir, 'SOUL.md'), 'utf8'), expectedSoul(config));
  const sheetLink = join(profileHome, 'pstack-models.md');
  assert.equal(readlinkSync(sheetLink), join(home, '.claude', 'pstack-models.md'));

  const before = [snapshotTree(home), snapshotTree(data)];
  const second = run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
  assert.deepEqual([snapshotTree(home), snapshotTree(data)], before);

  const un = run(env, 'uninstall');
  assert.equal(un.status, 0, un.stdout + un.stderr);
  assert.throws(() => lstatSync(sheetLink), { code: 'ENOENT' });
});

test('bank setup keeps a hand-edited SOUL.md and reports conflict naming the file', () => {
  const home = prepareHome();
  const dir = seedBot(home, 'edited', { repos: ['/repos/one'], preset: 'cheap' });
  const env = setupEnv(home);
  assert.equal(run(env, 'setup').status, 0);
  const soulPath = join(dir, 'SOUL.md');
  const edited = readFileSync(soulPath, 'utf8') + '\nMy hand edit\n';
  writeFileSync(soulPath, edited);

  const r = run(env, 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/edited\/SOUL\.md$/m);
  assert.equal(readFileSync(soulPath, 'utf8'), edited);
});

test('bank setup updates an unchanged SOUL.md after config/template changes and updates a pre-SM-22 legacy SOUL.md', () => {
  const home = prepareHome();
  const tracked = seedBot(home, 'tracked', { repos: ['/repos/one'], preset: 'cheap' });
  const legacyDir = seedBot(home, 'legacy', { name: 'Legacy Bot', repos: ['/repos/two'] });
  writeFileSync(join(legacyDir, 'SOUL.md'), expectedSoul({ name: 'Legacy Bot', repos: ['/repos/two'] }, { legacy: true }));
  const env = setupEnv(home);

  const first = run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /^created ~\/\.orca\/bots\/tracked\/SOUL\.md$/m);
  assert.match(first.stdout, /^updated ~\/\.orca\/bots\/legacy\/SOUL\.md$/m);
  assert.equal(readFileSync(join(legacyDir, 'SOUL.md'), 'utf8'), expectedSoul({ name: 'Legacy Bot', repos: ['/repos/two'] }));
  assert.equal(existsSync(join(tracked, 'bot-souls.json')), false);

  writeFileSync(join(tracked, 'bank-bot.json'), JSON.stringify({ repos: ['/repos/one'], preset: 'fast' }));
  const second = run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /^updated ~\/\.orca\/bots\/tracked\/SOUL\.md$/m);
  assert.equal(readFileSync(join(tracked, 'SOUL.md'), 'utf8'), expectedSoul({ name: 'tracked', repos: ['/repos/one'], preset: 'fast' }));
});

const START_LEAD_SRC = join(ROOT_DIR, 'prompts', 'bots', 'skills', 'start-lead');
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

test('bank setup copies start-lead skill, preserves executable mode, updates tracked stale file, and reruns ok', () => {
  const home = prepareHome();
  const bot = seedBot(home, 'demo', { repos: ['/repos/one'], preset: 'cheap' });
  const env = setupEnv(home);

  const first = run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const skillDir = join(bot, 'skills', 'start-lead');
  assert.match(first.stdout, /^created ~\/\.orca\/bots\/demo\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(first.stdout, /^created ~\/\.orca\/bots\/demo\/skills\/start-lead\/start-lead\.sh$/m);
  assert.deepEqual(readFileSync(join(skillDir, 'SKILL.md')), readFileSync(join(START_LEAD_SRC, 'SKILL.md')));
  assert.deepEqual(readFileSync(join(skillDir, 'start-lead.sh')), readFileSync(join(START_LEAD_SRC, 'start-lead.sh')));
  assert.equal(lstatSync(join(skillDir, 'start-lead.sh')).mode & 0o777, 0o755);

  const before = snapshotTree(home);
  const second = run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /^ok ~\/\.orca\/bots\/demo\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(second.stdout, /^ok ~\/\.orca\/bots\/demo\/skills\/start-lead\/start-lead\.sh$/m);
  assert.deepEqual(snapshotTree(home), before);

  const stateFile = join(home, '.config', 'luna-bank', 'bot-souls.json');
  const hashes = JSON.parse(readFileSync(stateFile, 'utf8'));
  const oldContent = '# old start-lead\n';
  const scriptDest = join(skillDir, 'start-lead.sh');
  writeFileSync(scriptDest, oldContent);
  chmodSync(scriptDest, 0o644);
  hashes[resolve(scriptDest)] = sha256(oldContent);
  writeFileSync(stateFile, JSON.stringify(hashes, null, 2) + '\n');

  const third = run(env, 'setup');
  assert.equal(third.status, 0, third.stdout + third.stderr);
  assert.match(third.stdout, /^updated ~\/\.orca\/bots\/demo\/skills\/start-lead\/start-lead\.sh$/m);
  assert.deepEqual(readFileSync(scriptDest), readFileSync(join(START_LEAD_SRC, 'start-lead.sh')));
  assert.equal(lstatSync(scriptDest).mode & 0o777, 0o755);
});

test('bank setup keeps hand-edited start-lead skill file and reports conflict', () => {
  const home = prepareHome();
  const bot = seedBot(home, 'edited', { repos: ['/repos/one'] });
  const env = setupEnv(home);
  assert.equal(run(env, 'setup').status, 0);

  const skillFile = join(bot, 'skills', 'start-lead', 'SKILL.md');
  const edited = readFileSync(skillFile, 'utf8') + '\nlocal tweak\n';
  writeFileSync(skillFile, edited);

  const r = run(env, 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/edited\/skills\/start-lead\/SKILL\.md$/m);
  assert.equal(readFileSync(skillFile, 'utf8'), edited);
});

test('bank setup --dry reports shared skill actions and writes no dirs or files', () => {
  const home = prepareHome();
  const bot = seedBot(home, 'drybot', { repos: ['/repos/one'] });
  const before = snapshotTree(home);

  const r = run(setupEnv(home), 'setup', '--dry');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^would create ~\/\.orca\/bots\/drybot\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(r.stdout, /^would create ~\/\.orca\/bots\/drybot\/skills\/start-lead\/start-lead\.sh$/m);
  assert.equal(existsSync(join(bot, 'skills')), false);
  assert.deepEqual(snapshotTree(home), before);
});

test('bank setup reports symlink, directory, and hardlink conflicts on shared skill paths', () => {
  const home = prepareHome();
  const linkedFile = seedBot(home, 'linked-file', { repos: ['/repos/one'] });
  mkdirSync(join(linkedFile, 'skills', 'start-lead'), { recursive: true });
  const target = join(tmp('skill-target-'), 'SKILL.md');
  writeFileSync(target, 'target skill\n');
  symlinkSync(target, join(linkedFile, 'skills', 'start-lead', 'SKILL.md'));

  const hardFile = seedBot(home, 'hard-file', { repos: ['/repos/one'] });
  mkdirSync(join(hardFile, 'skills', 'start-lead'), { recursive: true });
  const shared = join(tmp('skill-hard-'), 'SKILL.md');
  writeFileSync(shared, 'shared skill\n');
  linkSync(shared, join(hardFile, 'skills', 'start-lead', 'SKILL.md'));

  const dirAsFile = seedBot(home, 'dir-as-file', { repos: ['/repos/one'] });
  mkdirSync(join(dirAsFile, 'skills', 'start-lead', 'SKILL.md'), { recursive: true });

  const linkedDir = seedBot(home, 'linked-dir', { repos: ['/repos/one'] });
  const extDir = tmp('skill-dir-target-');
  mkdirSync(join(linkedDir, 'skills'), { recursive: true });
  symlinkSync(extDir, join(linkedDir, 'skills', 'start-lead'));

  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/linked-file\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/hard-file\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/dir-as-file\/skills\/start-lead\/SKILL\.md$/m);
  assert.match(r.stdout, /^conflict ~\/\.orca\/bots\/linked-dir\/skills\/start-lead$/m);
  assert.equal(readlinkSync(join(linkedFile, 'skills', 'start-lead', 'SKILL.md')), target);
  assert.equal(lstatSync(shared).nlink, 2);
  assert.ok(lstatSync(join(dirAsFile, 'skills', 'start-lead', 'SKILL.md')).isDirectory());
  assert.equal(readlinkSync(join(linkedDir, 'skills', 'start-lead')), extDir);
});

test('bank setup leaves other bot skills and unmanaged bots untouched', () => {
  const home = prepareHome();
  const managed = seedBot(home, 'managed', { repos: ['/repos/one'] });
  const otherSkill = join(managed, 'skills', 'verify-pr', 'SKILL.md');
  mkdirSync(join(managed, 'skills', 'verify-pr'), { recursive: true });
  writeFileSync(otherSkill, '# custom verify-pr\n');

  const plain = seedBot(home, 'plain');
  mkdirSync(join(plain, 'skills', 'start-lead'), { recursive: true });
  const plainSkill = join(plain, 'skills', 'start-lead', 'SKILL.md');
  writeFileSync(plainSkill, '# hand maintained\n');

  const r = run(setupEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(otherSkill, 'utf8'), '# custom verify-pr\n');
  assert.equal(readFileSync(plainSkill, 'utf8'), '# hand maintained\n');
  assert.ok(existsSync(join(managed, 'skills', 'start-lead', 'start-lead.sh')));
});
