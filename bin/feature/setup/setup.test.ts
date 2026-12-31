import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { g, mkrepo, note, put, snapshotTree, tmp } from '../../testkit.ts';
import { homeDir } from '../../infra/roots.ts';
import { readPstackVersion } from '../../entity/pstack-models.ts';
import { orcaClaudeProfilesDir } from './setup-pstack.ts';
import { ROOT_DIR, callerConfig, claudeEnv, runAsync as run, seedAgyPstack, seedPinnedPstack, tmp as setupTmp } from './setup-helpers.ts';

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fn(); } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('orcaClaudeProfilesDir: uses ORCA_USER_DATA_PATH/claude-profiles when set and present, else the Mac path', () => {
  const mac = join(homeDir(), 'Library', 'Application Support', 'orca', 'claude-profiles');
  const data = tmp('orca-data-');
  const profiles = join(data, 'claude-profiles');
  mkdirSync(profiles, { recursive: true });
  withEnv({ ORCA_USER_DATA_PATH: data }, () => assert.equal(orcaClaudeProfilesDir(), profiles));
  withEnv({ ORCA_USER_DATA_PATH: tmp('orca-no-profiles-') }, () => assert.equal(orcaClaudeProfilesDir(), mac));
  withEnv({ ORCA_USER_DATA_PATH: undefined }, () => assert.equal(orcaClaudeProfilesDir(), mac));
});

const copiedFramework = () => {
  const root = tmp('setup-fw-');
  for (const entry of ['bin', 'config', 'prompts', 'adapters', 'hooks', '.claude-plugin', 'CLAUDE.md']) {
    cpSync(join(ROOT_DIR, entry), join(root, entry), { recursive: true });
  }
  return root;
};

test('Claude wiring: links, plugin staging, hooks, playbook and model sheets', async () => {
  const home = setupTmp(), log = join(tmp('setup-log-'), 'calls.txt');
  seedPinnedPstack(home);
  const env = claudeEnv(home, { log });
  const r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const cfg = join(home, '.config/luna-bank');
  assert.equal(realpathSync(join(cfg, 'framework')), realpathSync(ROOT_DIR));
  assert.equal(realpathSync(join(cfg, 'bank')), realpathSync(join(home, 'bank')));
  assert.equal(realpathSync(join(home, '.local/bin/bank')), realpathSync(join(ROOT_DIR, 'bin/bank.ts')));
  assert.equal(realpathSync(join(home, '.claude/CLAUDE.md')), realpathSync(join(ROOT_DIR, 'prompts/global/CLAUDE.md')));
  assert.equal(realpathSync(join(home, '.agents/playbooks/bank.md')), realpathSync(join(ROOT_DIR, 'prompts/pstack/bank.md')));
  assert.equal(realpathSync(join(home, '.claude/skills/handoff')), realpathSync(join(ROOT_DIR, 'prompts/commands/handoff')));
  assert.equal(realpathSync(join(home, '.claude/skills/gemini-research')), realpathSync(join(ROOT_DIR, 'prompts/skills/utility/gemini-research')));
  assert.equal(readlinkSync(join(home, '.claude/rules/pstack-models.md')), '../pstack-models.md');
  assert.match(readFileSync(join(home, '.claude/pstack-models.md'), 'utf8'), /feature, refactoring: sonnet\n/);

  const stage = join(cfg, 'plugin-source');
  assert.deepEqual(readFileSync(join(stage, 'hooks/hooks.json')), readFileSync(join(ROOT_DIR, 'hooks/hooks.json')));
  assert.match(String(JSON.parse(readFileSync(join(stage, '.claude-plugin/plugin.json'), 'utf8')).version), /^[0-9a-f]{12}$/);
  assert.ok(existsSync(join(stage, 'prompts/agents/implementer.md')));
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, new RegExp(`plugin marketplace add ${stage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(calls, /plugin install luna-bank@luna-bank/);
  assert.match(r.stdout, /^ok check-playbooks\.mjs$/m);
  assert.match(r.stdout, /^ok plugin pstack@/m);
});

test('opencode wiring: plugin, session handle, agents, commands, cli and opencode config', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'], theme: { name: 'matrix' } }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'], plugins: ['other@latest'] }, null, 2) + '\n');
  const r = await run(claudeEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  assert.equal(realpathSync(join(oc, 'plugins/memory-bank.js')), realpathSync(join(ROOT_DIR, 'adapters/opencode/bank.js')));
  assert.equal(realpathSync(join(oc, 'bank-session-handle')), realpathSync(join(ROOT_DIR, 'adapters/opencode/session-handle')));
  assert.deepEqual(JSON.parse(readFileSync(join(oc, 'cli.json'), 'utf8')).plugins, ['./statusline', './bank-session-handle']);
  for (const f of ['implementer.md', 'researcher.md', 'reviewer.md', 'thinker.md']) {
    assert.equal(realpathSync(join(oc, 'agents', f)), realpathSync(join(ROOT_DIR, 'prompts/agents', f)), f);
  }
  assert.equal(realpathSync(join(oc, 'commands/handoff.md')), realpathSync(join(ROOT_DIR, 'prompts/commands/handoff/SKILL.md')));
  assert.equal(existsSync(join(oc, 'commands/curate.md')), false);

  const ocCfg = JSON.parse(readFileSync(join(oc, 'opencode.json'), 'utf8'));
  assert.deepEqual(ocCfg.instructions, ['~/mine.md', join(oc, 'pstack-models.md')]);
  assert.ok(ocCfg.plugins.includes(`github:michael-denyer/pstack-claude#v${readPstackVersion(ROOT_DIR)}`));
  assert.ok(ocCfg.plugins.includes('other@latest'));
  assert.match(readFileSync(join(oc, 'pstack-models.md'), 'utf8'), /^# pstack model configuration$/m);
});

test('opencode setup writes a model sheet whose role lines carry effort levels, and a second run changes nothing', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  const env = claudeEnv(home);
  const first = await run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);

  const sheetPath = join(oc, 'pstack-models.md');
  const sheet = readFileSync(sheetPath, 'utf8');
  const cell = (role: string) => (sheet.split('\n').find(line => line.startsWith(`${role}: `)) ?? '').slice(role.length + 2);
  const short = (value: string) => value.split(',').map(entry => entry.trim().split('/').at(-1)).join(', ');
  assert.equal(short(cell('feature, refactoring')), 'deepseek-v4p1-flash-1214#high');
  assert.equal(short(cell('reviewer')), 'gpt-6.1-terra#medium');
  assert.equal(short(cell('escalation')), 'claude-opus-5-6#low');
  assert.equal(short(cell('arena runners')), 'gpt-6.1-terra#medium, deepseek-v4p1-flash-1214#high');
  assert.match(sheet, /^default effort: high$/m);

  const second = await run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(readFileSync(sheetPath, 'utf8'), sheet);
  assert.match(second.stdout, /^ok .*opencode\/pstack-models\.md$/m);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
});

test('agy wiring: GEMINI instructions, hooks entry preserving other hooks, skills and model sheet', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const gemini = join(home, '.gemini');
  mkdirSync(join(gemini, 'config'), { recursive: true });
  const other = { PreInvocation: [{ command: 'orca-status' }] };
  const hooksFile = join(gemini, 'config/hooks.json');
  writeFileSync(hooksFile, JSON.stringify({ 'orca-status': other }));
  const r = await run(claudeEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  assert.equal(realpathSync(join(gemini, 'GEMINI.md')), realpathSync(join(ROOT_DIR, 'prompts/global/CLAUDE.md')));
  const hooks = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.deepEqual(hooks['orca-status'], other);
  assert.equal(hooks['luna-bank'].SessionStart[0].command, 'node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/adapters/agy/bank.ts"');
  assert.equal(hooks['luna-bank'].PreToolUse[0].matcher, '*');
  for (const event of ['SessionStart', 'PreInvocation', 'Stop', 'PreToolUse', 'PostToolUse']) assert.ok(hooks['luna-bank'][event], event);
  assert.equal(realpathSync(join(gemini, 'config/skills/handoff')), realpathSync(join(ROOT_DIR, 'prompts/commands/handoff')));
  assert.equal(realpathSync(join(gemini, 'config/skills/gemini-research')), realpathSync(join(ROOT_DIR, 'prompts/skills/utility/gemini-research')));
  assert.match(readFileSync(join(gemini, 'config/pstack-models.md'), 'utf8'), /^# pstack model configuration$/m);
  assert.match(r.stdout, /^ok agy plugin pstack@/m);
});

test('setup --dry writes nothing anywhere in the temp HOME', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'] }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'] }, null, 2) + '\n');
  const before = snapshotTree(home);
  const r = await run(claudeEnv(home), 'setup', '--dry');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /would create/);
  assert.match(r.stdout, /^would update .*opencode\/cli\.json$/m);
  assert.deepEqual(snapshotTree(home), before);
});

test('setup second run changes nothing and reports no change', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  mkdirSync(join(home, '.config/opencode'), { recursive: true });
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  const env = claudeEnv(home);
  const first = await run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const before = snapshotTree(home);
  const second = await run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(snapshotTree(home), before);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
});

test('setup installs a bank command that runs from the shell', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const env = claudeEnv(home);
  const r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const h = spawnSync(join(home, '.local/bin/bank'), ['--help'], { env, encoding: 'utf8' });
  assert.equal(h.status, 0, h.stdout + h.stderr + (h.error?.message ?? ''));
  assert.match(h.stdout, /^bank - memory and kanban for agents$/m);
  assert.match(h.stdout, /^\s+setup\s+install into Claude, opencode and agy$/m);
});

test('setup relinks an old ~/.local/bin/bank link to an old framework bin/bank.mjs onto bin/bank.ts', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const old = tmp('old-framework-');
  mkdirSync(join(old, 'bin'), { recursive: true });
  writeFileSync(join(old, 'bin/bank.mjs'), 'old\n');
  mkdirSync(join(old, 'prompts/pstack'), { recursive: true });
  writeFileSync(join(old, 'prompts/pstack/version'), '0.0.0\n');
  const linkPath = join(home, '.local/bin/bank');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(join(old, 'bin/bank.mjs'), linkPath);
  const env = claudeEnv(home);
  const r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^relinked ~\/\.local\/bin\/bank /m);
  assert.equal(readlinkSync(linkPath), join(ROOT_DIR, 'bin/bank.ts'));
  const h = spawnSync(linkPath, ['--help'], { env, encoding: 'utf8' });
  assert.equal(h.status, 0, h.stdout + h.stderr + (h.error?.message ?? ''));
});

const seedLinks = (links: Array<[string, string]>) => {
  for (const [p, target] of links) {
    mkdirSync(dirname(p), { recursive: true });
    symlinkSync(target, p);
  }
};

const lostLinks = (home: string, links: Array<[string, string]>) => links.filter(([p, target]) => {
  try { return readlinkSync(p) !== target; } catch { return true; }
}).map(([p]) => p.slice(home.length + 1));

const seedOldSystem = (home: string) => {
  const oc = join(home, '.config/opencode'), own = join(home, 'my-skills/mine');
  const claudeSkill = join(home, '.claude/skills/curate'), old = copiedFramework();
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'SKILL.md'), '# my skill\n');
  const staleLinks: Array<[string, string]> = [
    [claudeSkill, join(old, 'prompts/commands/curate')],
    [join(oc, 'commands/curate.md'), claudeSkill],
    [join(oc, 'skills/curate'), claudeSkill],
    [join(oc, 'commands/curate-doc.md'), join(claudeSkill, 'SKILL.md')],
  ];
  const userLinks: Array<[string, string]> = [
    [join(oc, 'skills/mine'), own],
    [join(oc, 'commands/mine.md'), join(own, 'SKILL.md')],
    [join(oc, 'skills/dead'), join(home, 'my-skills/gone')],
  ];
  seedLinks([...staleLinks, ...userLinks]);
  return { claudeSkill, staleLinks, userLinks };
};

test('setup rerun keeps user-created symlinks into this repo and still removes stale framework links', async () => {
  const home = setupTmp(), oc = join(home, '.config/opencode'), old = copiedFramework();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  mkdirSync(oc, { recursive: true });
  const env = claudeEnv(home);
  const first = await run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);

  const userLinks: Array<[string, string]> = [
    [join(home, '.claude/skills/my-handoff-copy'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(home, '.claude/skills/utility'), join(home, '.config/luna-bank/framework/prompts/skills/utility')],
    [join(home, '.claude/skills/my-curate'), join(old, 'prompts/commands/curate')],
    [join(home, '.claude/agents/reviewer.md'), join(ROOT_DIR, 'prompts/agents/reviewer.md')],
    [join(home, '.claude/rules/bank'), join(ROOT_DIR, 'prompts/protocol')],
    [join(home, '.gemini/config/skills/my-handoff-copy'), join(ROOT_DIR, 'prompts/commands/handoff')],
    [join(oc, 'agents/my-reviewer.md'), join(ROOT_DIR, 'prompts/agents/reviewer.md')],
    [join(oc, 'commands/my-handoff.md'), join(ROOT_DIR, 'prompts/commands/handoff/SKILL.md')],
    [join(home, '.agents/playbooks/orca.md'), join(ROOT_DIR, 'prompts/pstack/bank.md')],
  ];
  const stale: Array<[string, string]> = [
    [join(home, '.claude/skills/curate'), join(old, 'prompts/commands/curate')],
    [join(home, '.claude/agents/curate-extractor.md'), join(old, 'prompts/commands/curate/agents/curate-extractor.md')],
    [join(home, '.gemini/config/skills/curate'), join(old, 'prompts/commands/curate')],
    [join(oc, 'commands/curate.md'), join(old, 'prompts/commands/curate/SKILL.md')],
    [join(home, '.claude/skills/retired'), join(ROOT_DIR, 'prompts/commands/retired')],
    [join(oc, 'commands/retired.md'), join(ROOT_DIR, 'prompts/commands/retired/SKILL.md')],
    [join(oc, 'agents/retired.md'), join(ROOT_DIR, 'prompts/agents/retired.md')],
  ];
  seedLinks([...userLinks, ...stale]);

  const second = await run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(lostLinks(home, userLinks), []);
  for (const [p] of stale) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);
});

test('setup removes old-system opencode links pointing at a removed Claude skill link, and keeps user links', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const { staleLinks, userLinks } = seedOldSystem(home);
  const env = claudeEnv(home);
  const r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const [p] of staleLinks) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);
  assert.deepEqual(lostLinks(home, userLinks), []);
});

test('setup --dry lists old-system opencode links to removed Claude skill links and writes nothing', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const { staleLinks, userLinks } = seedOldSystem(home);
  const env = claudeEnv(home);
  const before = snapshotTree(home);
  const r = await run(env, 'setup', '--dry');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const [p] of staleLinks) assert.ok(r.stdout.includes(`would remove ${p.replace(home, '~')}\n`), `${p}\n${r.stdout}`);
  for (const [p] of userLinks) assert.ok(!r.stdout.includes(`would remove ${p.replace(home, '~')}\n`), `${p}\n${r.stdout}`);
  assert.deepEqual(snapshotTree(home), before);
});

test('setup second run with old-system links present changes nothing and reports no change', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const { staleLinks } = seedOldSystem(home);
  const env = claudeEnv(home);
  const first = await run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  for (const [p] of staleLinks) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);
  const before = snapshotTree(home);
  const second = await run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(snapshotTree(home), before);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
});

test('setup reports a conflict for a user symlink into this repo under a name setup provides, and keeps it', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const userLinks: Array<[string, string]> = [
    [join(home, '.claude/skills/handoff'), join(ROOT_DIR, 'prompts/commands/log')],
    [join(home, '.claude/CLAUDE.md'), join(ROOT_DIR, 'prompts/global/references/final-report.md')],
  ];
  seedLinks(userLinks);
  const r = await run(claudeEnv(home), 'setup');
  assert.deepEqual(lostLinks(home, userLinks), []);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.claude\/skills\/handoff /m);
  assert.match(r.stdout, /^conflict ~\/\.claude\/CLAUDE\.md /m);
});

test('setup removes learned-skill links from the global and repo skills folders, and --dry only lists them', async () => {
  const home = setupTmp(), bank = join(home, 'bank'), repo = mkrepo('proj'), elsewhere = tmp('elsewhere-');
  const worktree = join(tmp('proj-wt-'), 'wt');
  g(repo, 'worktree', 'add', '-q', worktree, '-b', 'wt');
  seedPinnedPstack(home);
  mkdirSync(bank);
  g(bank, 'init', '-q');
  const skill = (name: string) => note('s').replace('---\n', `---\nname: ${name}\ndescription: "Use when testing."\n`);
  put(bank, 'skills/global/learned/SKILL.md', skill('learned'));
  put(bank, 'skills/proj/learned-repo/SKILL.md', skill('learned-repo'));
  put(bank, 'groups/team/group.json', JSON.stringify({ repos: [repo, join(home, 'missing-repo')], bots: [] }));
  put(bank, 'groups/team/guide.md', '# Team\n');
  symlinkSync(join(bank, 'skills/global/learned'), join(elsewhere, 'my-alias'));
  put(repo, '.claude/skills/real/SKILL.md', '# real\n');
  const skills = join(home, '.claude/skills'), repoSkills = join(repo, '.claude/skills'), wtSkills = join(worktree, '.claude/skills');
  const learned: Array<[string, string]> = [
    [join(skills, 'learned'), join(bank, 'skills/global/learned')],
    [join(skills, 'gone'), join(bank, 'skills/global/gone')],
    [join(skills, 'via-config'), join(home, '.config/luna-bank/bank/skills/global/learned')],
    [join(repoSkills, 'learned-repo'), join(bank, 'skills/proj/learned-repo')],
    [join(wtSkills, 'learned-repo'), join(bank, 'skills/proj/learned-repo')],
  ];
  const userLinks: Array<[string, string]> = [
    [join(skills, 'mine'), elsewhere],
    [join(skills, 'my-alias'), join(elsewhere, 'my-alias')],
    [join(repoSkills, 'mine'), elsewhere],
    [join(repoSkills, 'my-notes'), join(bank, 'groups/team')],
  ];
  seedLinks([[join(home, '.config/luna-bank/bank'), bank], ...learned, ...userLinks]);
  const env = claudeEnv(home, { bank }), before = [home, repo, worktree].map(d => snapshotTree(d));

  const dry = await run(env, 'setup', '--dry');
  assert.deepEqual([home, repo, worktree].map(d => snapshotTree(d)), before);
  assert.deepEqual(learned.filter(([p]) => !dry.stdout.includes(`would remove ${p.replace(home, '~')}\n`)), [], dry.stdout);

  const bankBefore = snapshotTree(join(bank, 'skills')), r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const [p] of learned) assert.throws(() => lstatSync(p), { code: 'ENOENT' }, p);
  assert.deepEqual(lostLinks(home, userLinks), []);
  assert.equal(readFileSync(join(repoSkills, 'real/SKILL.md'), 'utf8'), '# real\n');
  assert.deepEqual(snapshotTree(join(bank, 'skills')), bankBefore);
});

test('setup writes only below the temp HOME and MEMORY_BANK, and a conflict is reported and not overwritten', async () => {
  const base = tmp('setup-scope-'), home = join(base, 'home'), bank = join(base, 'bank');
  mkdirSync(home, { recursive: true });
  seedPinnedPstack(home);
  const env = claudeEnv(home, { bank });
  const before = snapshotTree(base);
  const ok = await run(env, 'setup');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const after = snapshotTree(base);
  for (const key of Object.keys(after)) {
    if (before[key] === after[key]) continue;
    assert.ok(key === 'home' || key === 'bank' || key.startsWith('home/') || key.startsWith('bank/'), `wrote outside scope: ${key}`);
  }
  assert.ok(existsSync(join(bank, '.git')));

  const conflictHome = setupTmp();
  seedPinnedPstack(conflictHome);
  mkdirSync(join(conflictHome, '.local/bin'), { recursive: true });
  writeFileSync(join(conflictHome, '.local/bin/bank'), 'mine\n');
  const r = await run(claudeEnv(conflictHome), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.local\/bin\/bank/m);
  assert.equal(readFileSync(join(conflictHome, '.local/bin/bank'), 'utf8'), 'mine\n');
});

test('setup and uninstall through the setup test helpers write nothing to the caller CLAUDE_CONFIG_DIR or XDG folders', () => {
  const caller = callerConfig(), before = caller.snapshot(), home = tmp('helper-home-');
  seedPinnedPstack(home);
  const helpers = pathToFileURL(join(ROOT_DIR, 'bin/feature/setup/setup-helpers.ts')).href;
  const code = `const { claudeEnv, runAsync: run } = await import(${JSON.stringify(helpers)});
    const env = claudeEnv(${JSON.stringify(home)});
    const left = Object.keys({ ...process.env, ...env }).filter(k => k === 'CLAUDE_CONFIG_DIR' || k.startsWith('XDG_'));
    const codes = [];
    for (const c of ['setup', 'uninstall']) codes.push((await run(env, c)).status);
    process.stdout.write(JSON.stringify({ left, codes }) + '\\n');`;
  const env: Record<string, string | undefined> = { ...process.env, ...caller.vars };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  assert.deepEqual(caller.snapshot(), before);
  assert.deepEqual(JSON.parse(r.stdout.split('\n')[0]), { left: [], codes: [0, 0] }, r.stdout + r.stderr);
});

test('setup repoints a symlink that goes through another symlink to the direct target, and uninstall removes it', async () => {
  const home = setupTmp(), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const indirect = join(home, 'indirect-framework');
  symlinkSync(ROOT_DIR, indirect);
  const linkPath = join(home, '.config/luna-bank/framework');
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(indirect, linkPath);
  const env = claudeEnv(home, { bank });

  const dry = await run(env, 'setup', '--dry');
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^would relink ~\/\.config\/luna-bank\/framework /m);
  assert.equal(readlinkSync(linkPath), indirect);

  const r = await run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^relinked ~\/\.config\/luna-bank\/framework /m);
  assert.equal(readlinkSync(linkPath), ROOT_DIR);

  const un = await run(env, 'uninstall');
  assert.equal(un.status, 0, un.stdout + un.stderr);
  assert.throws(() => lstatSync(linkPath), { code: 'ENOENT' });
});

test('setup keeps foreign Claude and opencode model sheets without GENERATED_LINE and reports conflict', async () => {
  const home = setupTmp(), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(oc, { recursive: true });
  const claudeSheet = join(home, '.claude/pstack-models.md');
  const ocSheet = join(oc, 'pstack-models.md');
  writeFileSync(claudeSheet, '# custom claude sheet\n');
  writeFileSync(ocSheet, '# custom opencode sheet\n');

  const r = await run(claudeEnv(home, { bank }), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.claude\/pstack-models\.md$/m);
  assert.match(r.stdout, /^conflict ~\/\.config\/opencode\/pstack-models\.md$/m);
  assert.equal(readFileSync(claudeSheet, 'utf8'), '# custom claude sheet\n');
  assert.equal(readFileSync(ocSheet, 'utf8'), '# custom opencode sheet\n');
});

test('setup updates stale Claude and opencode model sheets that still carry GENERATED_LINE', async () => {
  const home = setupTmp(), bank = join(home, 'bank');
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(oc, { recursive: true });
  const marker = 'Generated by bank setup from prompts/pstack/models.md; edit that file, not this one.';
  const claudeSheet = join(home, '.claude/pstack-models.md');
  const ocSheet = join(oc, 'pstack-models.md');
  writeFileSync(claudeSheet, `# old\n\n${marker}\nold: model\n`);
  writeFileSync(ocSheet, `# old\n\n${marker}\nold: model\n`);

  const r = await run(claudeEnv(home, { bank }), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^updated ~\/\.claude\/pstack-models\.md$/m);
  assert.match(r.stdout, /^updated ~\/\.config\/opencode\/pstack-models\.md$/m);
  assert.match(readFileSync(claudeSheet, 'utf8'), /feature, refactoring: sonnet\n/);
  assert.match(readFileSync(ocSheet, 'utf8'), /default effort: high/);
});

test('agy setup generates role agents with read-only tools for reviewer/researcher/thinker and write tools for implementer', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const agentsDir = join(home, '.gemini/config/agents');
  mkdirSync(agentsDir, { recursive: true });
  const env = claudeEnv(home);
  const first = await run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);

  const readOnly = '[read_file, run_command, manage_task, search_web]';
  const writable = '[read_file, write_file, edit_file, run_command, manage_task, search_web]';
  for (const role of ['implementer', 'reviewer', 'researcher', 'thinker']) {
    const text = readFileSync(join(agentsDir, `${role}.md`), 'utf8');
    assert.match(text, /# Generated by bank setup from prompts\/agents\/; edit that file, not this one\./, role);
    assert.match(text, new RegExp(`^name: ${role}$`, 'm'), role);
    assert.match(text, /^description: ".+"$/m, role);
    assert.ok(text.includes(`tools: ${role === 'implementer' ? writable : readOnly}`), `${role}: unexpected tools in ${text}`);
  }

  const before = snapshotTree(agentsDir);
  const second = await run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(snapshotTree(agentsDir), before);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
});

test('agy setup keeps foreign agent files, reports conflict on colliding name, and removes stale generated agent files', async () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const agentsDir = join(home, '.gemini/config/agents');
  mkdirSync(agentsDir, { recursive: true });
  const custom = join(agentsDir, 'my-custom.md');
  const collided = join(agentsDir, 'reviewer.md');
  const stale = join(agentsDir, 'retired.md');
  writeFileSync(custom, '---\nname: my-custom\n---\ncustom body\n');
  writeFileSync(collided, '---\nname: reviewer\n---\nuser reviewer\n');
  writeFileSync(stale, '---\n# Generated by bank setup from prompts/agents/; edit that file, not this one.\nname: retired\n---\nold\n');

  const r = await run(claudeEnv(home), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.gemini\/config\/agents\/reviewer\.md$/m);
  assert.equal(readFileSync(collided, 'utf8'), '---\nname: reviewer\n---\nuser reviewer\n');
  assert.equal(readFileSync(custom, 'utf8'), '---\nname: my-custom\n---\ncustom body\n');
  assert.equal(existsSync(stale), false);
});
