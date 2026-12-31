import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { snapshotTree } from '../../testkit.ts';
import { ROOT_DIR, claudeEnv, runAsync as run, seedAgyPstack, seedPinnedPstack, tmp } from './setup-helpers.ts';

const OLD_FILES = [
  'prompts/global/CLAUDE.md',
  'prompts/pstack/bank.md',
  'prompts/pstack/models.md',
  'prompts/protocol/dispatch.md',
  'prompts/skills/utility/gemini-research/SKILL.md',
  'prompts/skills/audit/audit-knowledge/SKILL.md',
  'prompts/commands/handoff/SKILL.md',
  'prompts/commands/curate/SKILL.md',
  'prompts/commands/curate/agents/curate-extractor.md',
  'prompts/agents/implementer.md',
  'prompts/agents/researcher.md',
  'prompts/agents/reviewer.md',
  'prompts/agents/thinker.md',
  'adapters/opencode/bank.js',
  'adapters/opencode/session-handle/tui.js',
  'bin/bank.mjs',
];

function oldFramework() {
  const root = tmp('old-framework-');
  mkdirSync(join(root, 'prompts/pstack'), { recursive: true });
  writeFileSync(join(root, 'prompts/pstack/version'), '0.0.0\n');
  for (const rel of OLD_FILES) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), `old ${rel}\n`);
  }
  return root;
}

function seedOldHome(home: string, old: string, bank: string) {
  mkdirSync(join(bank, 'rules/global'), { recursive: true });
  const links: Array<[string, string]> = [
    [join(home, '.config/luna-bank/framework'), old],
    [join(home, '.local/bin/bank'), join(old, 'bin/bank.mjs')],
    [join(home, '.claude/CLAUDE.md'), join(old, 'prompts/global/CLAUDE.md')],
    [join(home, '.claude/skills/handoff'), join(old, 'prompts/commands/handoff')],
    [join(home, '.claude/skills/gemini-research'), join(old, 'prompts/skills/utility/gemini-research')],
    [join(home, '.claude/skills/curate'), join(old, 'prompts/commands/curate')],
    [join(home, '.claude/skills/audit-knowledge'), join(old, 'prompts/skills/audit/audit-knowledge')],
    [join(home, '.claude/agents/curate-extractor.md'), join(old, 'prompts/commands/curate/agents/curate-extractor.md')],
    [join(home, '.claude/rules/bank'), join(bank, 'rules/global')],
    [join(home, '.agents/playbooks/bank.md'), join(old, 'prompts/pstack/bank.md')],
    [join(home, '.config/opencode/plugins/memory-bank.js'), join(old, 'adapters/opencode/bank.js')],
    [join(home, '.config/opencode/bank-session-handle'), join(old, 'adapters/opencode/session-handle')],
    [join(home, '.config/opencode/commands/handoff.md'), join(old, 'prompts/commands/handoff/SKILL.md')],
    [join(home, '.config/opencode/commands/curate.md'), join(old, 'prompts/commands/curate/SKILL.md')],
    [join(home, '.config/opencode/agents/reviewer.md'), join(old, 'prompts/agents/reviewer.md')],
    [join(home, '.config/opencode/agents/curate-extractor.md'), join(old, 'prompts/commands/curate/agents/curate-extractor.md')],
    [join(home, '.gemini/GEMINI.md'), join(old, 'prompts/global/CLAUDE.md')],
    [join(home, '.gemini/config/skills/handoff'), join(old, 'prompts/commands/handoff')],
    [join(home, '.gemini/config/skills/curate'), join(old, 'prompts/commands/curate')],
  ];
  for (const [p, t] of links) {
    mkdirSync(dirname(p), { recursive: true });
    symlinkSync(t, p);
  }
  for (const rel of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'prompts/commands/handoff/SKILL.md', 'prompts/commands/curate/SKILL.md', 'prompts/commands/curate/agents/curate-extractor.md']) {
    const p = join(home, '.config/luna-bank/plugin-source', rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `old ${rel}\n`);
  }
  const oc = join(home, '.config/opencode');
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline', './bank-session-handle'] }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({
    instructions: ['~/mine.md', join(oc, 'pstack-models.md')],
    plugins: ['github:michael-denyer/pstack-claude#v1.0.1'],
  }, null, 2) + '\n');
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({
    'orca-status': { PreInvocation: [{ command: 'orca-status' }] },
    'luna-bank': { SessionStart: [{ type: 'command', command: `node "${old}/adapters/agy/bank.mjs"` }] },
  }, null, 2) + '\n');

  const userSkill = join(home, '.claude/skills/user-skill/SKILL.md');
  mkdirSync(dirname(userSkill), { recursive: true });
  writeFileSync(userSkill, '# user skill\n');
  const userNote = join(oc, 'commands/user-note.md');
  mkdirSync(dirname(userNote), { recursive: true });
  writeFileSync(userNote, 'user note\n');
}

test('new setup takes over old-system links, removes old links this repo does not provide, and keeps user files', async () => {
  const home = tmp('setup-takeover-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const old = oldFramework();
  seedOldHome(home, old, bank);
  const foreignTarget = tmp('foreign-target-');
  symlinkSync(foreignTarget, join(home, '.claude/skills/foreign-link'));
  const r = await run(claudeEnv(home, { bank }), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const live: Array<[string, string]> = [
    [join(home, '.config/luna-bank/framework'), ROOT_DIR],
    [join(home, '.local/bin/bank'), join(ROOT_DIR, 'bin/bank.ts')],
    [join(home, '.claude/CLAUDE.md'), join(ROOT_DIR, 'prompts/global/CLAUDE.md')],
    [join(home, '.claude/skills/handoff'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(home, '.claude/skills/gemini-research'), join(ROOT_DIR, 'prompts/skills/utility/gemini-research')],
    [join(home, '.config/opencode/plugins/memory-bank.js'), join(ROOT_DIR, 'adapters/opencode/bank.js')],
    [join(home, '.config/opencode/bank-session-handle'), join(ROOT_DIR, 'adapters/opencode/session-handle')],
    [join(home, '.config/opencode/commands/handoff.md'), join(ROOT_DIR, 'prompts/commands/handoff/SKILL.md')],
    [join(home, '.config/opencode/agents/reviewer.md'), join(ROOT_DIR, 'prompts/agents/reviewer.md')],
    [join(home, '.gemini/GEMINI.md'), join(ROOT_DIR, 'prompts/global/CLAUDE.md')],
    [join(home, '.gemini/config/skills/handoff'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(home, '.agents/playbooks/bank.md'), join(ROOT_DIR, 'prompts/pstack/bank.md')],
  ];
  for (const [p, target] of live) assert.equal(realpathSync(p), realpathSync(target), p);

  const removed: string[] = [
    join(home, '.claude/skills/curate'),
    join(home, '.claude/skills/audit-knowledge'),
    join(home, '.claude/agents/curate-extractor.md'),
    join(home, '.claude/rules/bank'),
    join(home, '.config/opencode/commands/curate.md'),
    join(home, '.config/opencode/agents/curate-extractor.md'),
    join(home, '.gemini/config/skills/curate'),
  ];
  for (const p of removed) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);

  assert.equal(readFileSync(join(home, '.claude/skills/user-skill/SKILL.md'), 'utf8'), '# user skill\n');
  assert.equal(readFileSync(join(home, '.config/opencode/commands/user-note.md'), 'utf8'), 'user note\n');
  assert.equal(realpathSync(join(home, '.claude/skills/foreign-link')), realpathSync(foreignTarget));
});

test('new setup replaces an old plugin-source with exactly the plugin files of this repo', async () => {
  const home = tmp('setup-plugin-takeover-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  seedOldHome(home, oldFramework(), bank);
  const r = await run(claudeEnv(home, { bank }), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const expected = ['.claude-plugin', 'hooks', 'prompts', 'prompts/agents', 'prompts/commands'];
  for (const dir of ['.claude-plugin', 'hooks', 'prompts/agents', 'prompts/commands']) {
    expected.push(...Object.keys(snapshotTree(join(ROOT_DIR, dir))).map(rel => `${dir}/${rel}`));
  }
  const staged = snapshotTree(join(home, '.config/luna-bank/plugin-source'));
  assert.deepEqual(Object.keys(staged).sort(), expected.sort());
  assert.equal(staged['prompts/commands/handoff/SKILL.md'], readFileSync(join(ROOT_DIR, 'prompts/commands/handoff/SKILL.md'), 'utf8'));
});

test('uninstall removes only what this repo owns, reverts config, and preserves user-written files', async () => {
  const home = tmp('setup-uninstall-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const old = oldFramework();
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'], theme: { name: 'matrix' } }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'], plugins: ['other@latest'] }, null, 2) + '\n');
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ 'orca-status': { keep: true } }, null, 2) + '\n');
  const env = claudeEnv(home, { bank });
  const setup = await run(env, 'setup');
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);

  const userSkill = join(home, '.claude/skills/user-skill/SKILL.md');
  mkdirSync(dirname(userSkill), { recursive: true });
  writeFileSync(userSkill, '# user skill\n');
  const userNote = join(oc, 'commands/user-note.md');
  writeFileSync(userNote, 'user note\n');
  const userAgent = join(home, '.claude/agents/my-agent.md');
  mkdirSync(dirname(userAgent), { recursive: true });
  writeFileSync(userAgent, '# my agent\n');
  const userPlugin = join(oc, 'plugins/user-plugin.js');
  writeFileSync(userPlugin, '// user plugin\n');
  const foreignTarget = tmp('foreign-target-');
  symlinkSync(foreignTarget, join(home, '.claude/skills/foreign-link'));
  const oldLink = join(home, '.local/bin/other');
  mkdirSync(dirname(oldLink), { recursive: true });
  symlinkSync(join(old, 'bin/bank.mjs'), oldLink);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const gone: string[] = [
    join(home, '.local/bin/bank'),
    join(home, '.config/luna-bank/framework'),
    join(home, '.config/luna-bank/bank'),
    join(home, '.config/luna-bank/plugin-source'),
    join(home, '.claude/CLAUDE.md'),
    join(home, '.claude/skills/handoff'),
    join(home, '.claude/skills/gemini-research'),
    join(home, '.claude/rules/pstack-models.md'),
    join(home, '.agents/playbooks/bank.md'),
    join(oc, 'plugins/memory-bank.js'),
    join(oc, 'bank-session-handle'),
    join(oc, 'agents/reviewer.md'),
    join(oc, 'commands/handoff.md'),
    join(oc, 'pstack-models.md'),
    join(home, '.claude/pstack-models.md'),
    join(home, '.gemini/GEMINI.md'),
    join(home, '.gemini/config/skills/handoff'),
    join(home, '.gemini/config/pstack-models.md'),
  ];
  for (const p of gone) assert.equal(existsSync(p), false, p);

  assert.deepEqual(JSON.parse(readFileSync(join(oc, 'cli.json'), 'utf8')), { plugins: ['./statusline'], theme: { name: 'matrix' } });
  const ocCfg = JSON.parse(readFileSync(join(oc, 'opencode.json'), 'utf8'));
  assert.deepEqual(ocCfg.instructions, ['~/mine.md']);
  assert.ok(ocCfg.plugins.includes('other@latest'));
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8')), { 'orca-status': { keep: true } });

  assert.equal(readFileSync(userSkill, 'utf8'), '# user skill\n');
  assert.equal(readFileSync(userNote, 'utf8'), 'user note\n');
  assert.equal(readFileSync(userAgent, 'utf8'), '# my agent\n');
  assert.equal(readFileSync(userPlugin, 'utf8'), '// user plugin\n');
  assert.equal(realpathSync(join(home, '.claude/skills/foreign-link')), realpathSync(foreignTarget));
  assert.equal(readlinkSync(oldLink), join(old, 'bin/bank.mjs'));
});

test('uninstall keeps user-created symlinks into this repo and removes the links setup wrote', async () => {
  const home = tmp('setup-user-links-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  const env = claudeEnv(home, { bank });
  const setup = await run(env, 'setup');
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);

  const userLinks: Array<[string, string]> = [
    [join(home, '.claude/skills/my-handoff-copy'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(home, '.claude/skills/utility'), join(ROOT_DIR, 'prompts/skills/utility')],
    [join(home, '.claude/agents/reviewer.md'), join(ROOT_DIR, 'prompts/agents/reviewer.md')],
    [join(home, '.gemini/config/skills/my-handoff-copy'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(oc, 'agents/my-reviewer.md'), join(ROOT_DIR, 'prompts/agents/reviewer.md')],
    [join(oc, 'commands/my-handoff.md'), join(ROOT_DIR, 'prompts/commands/handoff/SKILL.md')],
    [join(home, '.agents/playbooks/orca.md'), join(ROOT_DIR, 'prompts/pstack/bank.md')],
  ];
  for (const [p, target] of userLinks) {
    mkdirSync(dirname(p), { recursive: true });
    symlinkSync(target, p);
  }
  const retired = [
    [join(home, '.claude/skills/retired'), join(ROOT_DIR, 'prompts/commands/retired')],
    [join(oc, 'commands/retired.md'), join(ROOT_DIR, 'prompts/commands/retired/SKILL.md')],
    [join(oc, 'agents/retired.md'), join(ROOT_DIR, 'prompts/agents/retired.md')],
  ];
  for (const [p, target] of retired) symlinkSync(target, p);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lost = userLinks.filter(([p, target]) => {
    try { return readlinkSync(p) !== target; } catch { return true; }
  }).map(([p]) => p.slice(home.length + 1));
  assert.deepEqual(lost, []);
  for (const p of [
    join(home, '.claude/skills/handoff'),
    join(home, '.claude/skills/gemini-research'),
    join(home, '.gemini/config/skills/handoff'),
    join(oc, 'agents/reviewer.md'),
    join(oc, 'commands/handoff.md'),
    join(home, '.agents/playbooks/bank.md'),
    ...retired.map(([p]) => p),
  ]) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);
});

test('uninstall removes a bank CLI link that points to the old bin/bank.mjs entry', async () => {
  const home = tmp('setup-old-cli-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);
  const linkPath = join(home, '.local/bin/bank');
  unlinkSync(linkPath);
  symlinkSync(join(ROOT_DIR, 'bin/bank.mjs'), linkPath);
  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(linkPath), false);
});

test('uninstall removes plugin-source whole, and --dry only lists it', async () => {
  const home = tmp('setup-plugin-remove-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const env = claudeEnv(home, { bank });
  const setup = await run(env, 'setup');
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  const stage = join(home, '.config/luna-bank/plugin-source');
  mkdirSync(join(stage, 'prompts/commands/curate'), { recursive: true });
  writeFileSync(join(stage, 'prompts/commands/curate/SKILL.md'), '# curate\n');

  const before = snapshotTree(home), dry = await run(env, 'uninstall', '--dry');
  assert.ok(dry.stdout.split('\n').includes(`would remove ${stage}`), dry.stdout);
  assert.deepEqual(snapshotTree(home), before);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(stage), false);
});

test('uninstall keeps a foreign model sheet without GENERATED_LINE and its opencode instruction', async () => {
  const home = tmp('setup-foreign-sheet-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(oc, { recursive: true });
  const claudeSheet = join(home, '.claude/pstack-models.md');
  const ocSheet = join(oc, 'pstack-models.md');
  writeFileSync(claudeSheet, '# hand-written claude sheet\n');
  writeFileSync(ocSheet, '# hand-written opencode sheet\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md', ocSheet] }, null, 2) + '\n');
  const env = claudeEnv(home, { bank });
  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^skip .*\.claude\/pstack-models\.md$/m);
  assert.match(r.stdout, /^skip .*opencode\/pstack-models\.md$/m);
  assert.equal(readFileSync(claudeSheet, 'utf8'), '# hand-written claude sheet\n');
  assert.equal(readFileSync(ocSheet, 'utf8'), '# hand-written opencode sheet\n');
  const instructions = JSON.parse(readFileSync(join(oc, 'opencode.json'), 'utf8')).instructions;
  assert.ok(instructions.includes(ocSheet));
});

test('uninstall removes generated model sheets even after models.md changed', async () => {
  const home = tmp('setup-stale-sheet-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'] }, null, 2) + '\n');
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);
  const claudeSheet = join(home, '.claude/pstack-models.md');
  const ocSheet = join(oc, 'pstack-models.md');
  writeFileSync(claudeSheet, readFileSync(claudeSheet, 'utf8').replace('sonnet', 'older-model'));
  writeFileSync(ocSheet, readFileSync(ocSheet, 'utf8').replace('default effort: high', 'default effort: low'));

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(claudeSheet), false);
  assert.equal(existsSync(ocSheet), false);
  const instructions = JSON.parse(readFileSync(join(oc, 'opencode.json'), 'utf8')).instructions;
  assert.deepEqual(instructions, ['~/mine.md']);
});

test('uninstall exits 1 and lists failing path on stderr when removing from a read-only directory', async () => {
  const home = tmp('setup-ro-uninstall-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);
  const binDir = join(home, '.local/bin');
  const bankLink = join(binDir, 'bank');
  chmodSync(binDir, 0o555);
  try {
    const r = await run(env, 'uninstall');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`failed to remove ${bankLink.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    chmodSync(binDir, 0o755);
  }
});

test('uninstall prints one line for each pstack part that stays installed', async () => {
  const home = tmp('setup-kept-pstack-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  writeFileSync(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({
    'pstack-claude': { source: { source: 'git', url: 'https://github.com/michael-denyer/pstack-claude.git', ref: 'v1.0.1' } },
  }, null, 2) + '\n');
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ plugins: ['github:michael-denyer/pstack-claude#v1.0.1'] }, null, 2) + '\n');
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^kept pstack plugin \(claude\): pstack@pstack-claude /m);
  assert.match(r.stdout, /^kept pstack marketplace \(claude\): pstack-claude$/m);
  assert.match(r.stdout, /^kept pstack plugin \(agy\): .*\.gemini\/config\/plugins\/pstack$/m);
  assert.match(r.stdout, /^kept pstack plugin \(opencode\): .*opencode\.json github:michael-denyer\/pstack-claude#v/m);

  const emptyHome = tmp('setup-no-pstack-');
  const emptyRun = await run(claudeEnv(emptyHome, { bank: join(emptyHome, 'bank') }), 'uninstall');
  assert.equal(emptyRun.status, 0, emptyRun.stdout + emptyRun.stderr);
  assert.doesNotMatch(emptyRun.stdout, /^kept pstack /m);
});

test('uninstall prints kept lines for bot-souls.json and managed bots SOUL.md', async () => {
  const home = tmp('setup-kept-bots-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const botDir = join(home, '.orca/bots/demo-bot');
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, 'bank-bot.json'), JSON.stringify({ name: 'Demo Bot', repos: ['/repos/demo'], preset: 'cheap' }) + '\n');
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^kept bot soul state: .*\.config\/luna-bank\/bot-souls\.json$/m);
  assert.match(r.stdout, /^kept bot SOUL\.md \(with bank block\): .*\.orca\/bots\/demo-bot\/SOUL\.md$/m);
  assert.match(r.stdout, /^kept bot skill: .*\.orca\/bots\/demo-bot\/skills\/start-lead$/m);
  assert.match(r.stdout, /^kept bot skill: .*\.orca\/bots\/demo-bot\/skills\/check-pr$/m);
  assert.ok(existsSync(join(botDir, 'skills', 'start-lead', 'SKILL.md')));
  assert.ok(existsSync(join(botDir, 'skills', 'start-lead', 'start-lead.sh')));
  assert.ok(existsSync(join(botDir, 'skills', 'check-pr', 'SKILL.md')));

  const emptyHome = tmp('setup-no-bots-');
  const emptyRun = await run(claudeEnv(emptyHome, { bank: join(emptyHome, 'bank') }), 'uninstall');
  assert.equal(emptyRun.status, 0, emptyRun.stdout + emptyRun.stderr);
  assert.doesNotMatch(emptyRun.stdout, /^kept bot /m);
});

test('uninstall removes generated agy agent files including stale ones, respects --dry, and keeps user-written agents', async () => {
  const home = tmp('setup-agy-agents-uninstall-'), bank = join(home, 'bank');
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const env = claudeEnv(home, { bank });
  assert.equal((await run(env, 'setup')).status, 0);

  const agentsDir = join(home, '.gemini/config/agents');
  const userAgent = join(agentsDir, 'custom.md');
  const staleAgent = join(agentsDir, 'retired.md');
  writeFileSync(userAgent, '---\nname: custom\n---\nmine\n');
  writeFileSync(staleAgent, '---\n# Generated by bank setup from prompts/agents/; edit that file, not this one.\nname: retired\n---\nold\n');

  const before = snapshotTree(agentsDir);
  const dry = await run(env, 'uninstall', '--dry');
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^would remove .*\.gemini\/config\/agents\/implementer\.md$/m);
  assert.match(dry.stdout, /^skip .*\.gemini\/config\/agents\/custom\.md$/m);
  assert.deepEqual(snapshotTree(agentsDir), before);

  const r = await run(env, 'uninstall');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const name of ['implementer.md', 'reviewer.md', 'researcher.md', 'thinker.md', 'retired.md']) {
    assert.equal(existsSync(join(agentsDir, name)), false, name);
  }
  assert.equal(readFileSync(userAgent, 'utf8'), '---\nname: custom\n---\nmine\n');
});
