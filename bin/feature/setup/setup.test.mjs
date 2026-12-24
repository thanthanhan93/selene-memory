import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { snapshotTree, tmp } from '../../testkit.mjs';
import { ROOT_DIR, claudeEnv, run, seedAgyPstack, seedPinnedPstack, tmp as setupTmp } from './setup-helpers.mjs';

const copiedFramework = () => {
  const root = tmp('setup-fw-');
  for (const entry of ['bin', 'config', 'prompts', 'adapters', 'hooks', '.claude-plugin', 'CLAUDE.md']) {
    cpSync(join(ROOT_DIR, entry), join(root, entry), { recursive: true });
  }
  return root;
};

/** @param {string} root @param {NodeJS.ProcessEnv} env @param {...string} args */
const runFrom = (root, env, ...args) => spawnSync(process.execPath, [join(root, 'bin/bank.mjs'), ...args], { env, encoding: 'utf8' });

test('Claude wiring: links, plugin staging, hooks, playbook and model sheets', () => {
  const home = setupTmp(), log = join(tmp('setup-log-'), 'calls.txt');
  seedPinnedPstack(home);
  const env = claudeEnv(home, { log });
  const r = run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const cfg = join(home, '.config/luna-bank');
  assert.equal(realpathSync(join(cfg, 'framework')), realpathSync(ROOT_DIR));
  assert.equal(realpathSync(join(cfg, 'bank')), realpathSync(join(home, 'bank')));
  assert.equal(realpathSync(join(home, '.local/bin/bank')), realpathSync(join(ROOT_DIR, 'bin/bank.mjs')));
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

test('opencode wiring: plugin, session handle, agents, commands, cli and opencode config', () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'], theme: { name: 'matrix' } }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'], plugins: ['other@latest'] }, null, 2) + '\n');
  const r = run(claudeEnv(home), 'setup');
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
  assert.ok(ocCfg.plugins.includes('github:michael-denyer/pstack-claude#v1.0.1'));
  assert.ok(ocCfg.plugins.includes('other@latest'));
  assert.match(readFileSync(join(oc, 'pstack-models.md'), 'utf8'), /^# pstack model configuration$/m);
});

test('agy wiring: GEMINI instructions, hooks entry preserving other hooks, skills and model sheet', () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const gemini = join(home, '.gemini');
  mkdirSync(join(gemini, 'config'), { recursive: true });
  const other = { PreInvocation: [{ command: 'orca-status' }] };
  const hooksFile = join(gemini, 'config/hooks.json');
  writeFileSync(hooksFile, JSON.stringify({ 'orca-status': other }));
  const r = run(claudeEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);

  assert.equal(realpathSync(join(gemini, 'GEMINI.md')), realpathSync(join(ROOT_DIR, 'prompts/global/CLAUDE.md')));
  const hooks = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.deepEqual(hooks['orca-status'], other);
  assert.equal(hooks['luna-bank'].SessionStart[0].command, 'node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/adapters/agy/bank.mjs"');
  assert.equal(hooks['luna-bank'].PreToolUse[0].matcher, '*');
  for (const event of ['SessionStart', 'PreInvocation', 'Stop', 'PreToolUse', 'PostToolUse']) assert.ok(hooks['luna-bank'][event], event);
  assert.equal(realpathSync(join(gemini, 'config/skills/handoff')), realpathSync(join(ROOT_DIR, 'prompts/commands/handoff')));
  assert.equal(realpathSync(join(gemini, 'config/skills/gemini-research')), realpathSync(join(ROOT_DIR, 'prompts/skills/utility/gemini-research')));
  assert.match(readFileSync(join(gemini, 'config/pstack-models.md'), 'utf8'), /^# pstack model configuration$/m);
  assert.match(r.stdout, /^ok agy plugin pstack@/m);
});

test('setup --dry writes nothing anywhere in the temp HOME', () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'] }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'] }, null, 2) + '\n');
  const before = snapshotTree(home);
  const r = run(claudeEnv(home), 'setup', '--dry');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /would create/);
  assert.match(r.stdout, /^would update .*opencode\/cli\.json$/m);
  assert.deepEqual(snapshotTree(home), before);
});

test('setup second run changes nothing and reports no change', () => {
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  mkdirSync(join(home, '.config/opencode'), { recursive: true });
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  const env = claudeEnv(home);
  const first = run(env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const before = snapshotTree(home);
  const second = run(env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(snapshotTree(home), before);
  assert.doesNotMatch(second.stdout, /^(created|updated|relinked|removed) /m);
});

test('setup rerun preserves a user file in plugin-source and removes stale repo-owned files', () => {
  const fw = copiedFramework();
  const home = setupTmp();
  seedPinnedPstack(home);
  seedAgyPstack(home);
  const env = claudeEnv(home);
  const stage = join(home, '.config/luna-bank/plugin-source');
  mkdirSync(join(fw, 'prompts/commands/legacy'), { recursive: true });
  writeFileSync(join(fw, 'prompts/commands/legacy/SKILL.md'), '# legacy\n');
  const first = runFrom(fw, env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.ok(existsSync(join(stage, 'prompts/commands/legacy/SKILL.md')));

  rmSync(join(fw, 'prompts/commands/legacy'), { recursive: true, force: true });
  const userFile = join(stage, 'notes/mine.md');
  mkdirSync(join(stage, 'notes'), { recursive: true });
  writeFileSync(userFile, '# my note\n');

  const second = runFrom(fw, env, 'setup');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(readFileSync(userFile, 'utf8'), '# my note\n');
  assert.equal(existsSync(join(stage, 'prompts/commands/legacy/SKILL.md')), false);
  assert.ok(existsSync(join(stage, 'prompts/commands/handoff/SKILL.md')));
});

test('setup rerun refuses to stage over a user file in plugin-source, reports the conflict, and recovers once it is gone', () => {
  const fw = copiedFramework();
  const home = setupTmp();
  seedPinnedPstack(home);
  const env = claudeEnv(home);
  const rel = 'prompts/commands/extra/SKILL.md';
  const stage = join(home, '.config/luna-bank/plugin-source');
  const first = runFrom(fw, env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);

  mkdirSync(join(stage, 'prompts/commands/extra'), { recursive: true });
  writeFileSync(join(stage, rel), '# user text\n');
  mkdirSync(join(fw, 'prompts/commands/extra'), { recursive: true });
  writeFileSync(join(fw, rel), '# repo text\n');

  const conflict = /^conflict ~\/\.config\/luna-bank\/plugin-source\/prompts\/commands\/extra\/SKILL\.md$/m;
  for (const args of [['setup'], ['setup'], ['setup', '--dry']]) {
    const r = runFrom(fw, env, ...args);
    assert.equal(readFileSync(join(stage, rel), 'utf8'), '# user text\n');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, conflict);
  }

  rmSync(join(stage, rel));
  const resolved = runFrom(fw, env, 'setup');
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
  assert.equal(readFileSync(join(stage, rel), 'utf8'), '# repo text\n');
});

test('setup rerun reports a user file that sits where the repo now stages a directory', () => {
  const fw = copiedFramework();
  const home = setupTmp();
  seedPinnedPstack(home);
  const env = claudeEnv(home);
  const first = runFrom(fw, env, 'setup');
  assert.equal(first.status, 0, first.stdout + first.stderr);

  const userFile = join(home, '.config/luna-bank/plugin-source/prompts/commands/extra');
  writeFileSync(userFile, 'user text\n');
  mkdirSync(join(fw, 'prompts/commands/extra'), { recursive: true });
  writeFileSync(join(fw, 'prompts/commands/extra/SKILL.md'), '# repo text\n');

  const r = runFrom(fw, env, 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.config\/luna-bank\/plugin-source\/prompts\/commands\/extra$/m);
  assert.equal(readFileSync(userFile, 'utf8'), 'user text\n');
});

test('setup writes only below the temp HOME and MEMORY_BANK, and a conflict is reported and not overwritten', () => {
  const base = tmp('setup-scope-'), home = join(base, 'home'), bank = join(base, 'bank');
  mkdirSync(home, { recursive: true });
  seedPinnedPstack(home);
  const env = claudeEnv(home, { bank });
  const before = snapshotTree(base);
  const ok = run(env, 'setup');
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
  const r = run(claudeEnv(conflictHome), 'setup');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^conflict ~\/\.local\/bin\/bank/m);
  assert.equal(readFileSync(join(conflictHome, '.local/bin/bank'), 'utf8'), 'mine\n');
});
