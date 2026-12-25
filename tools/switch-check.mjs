// Tool: switch check for old setup -> new setup -> new uninstall -> old setup. Run: node tools/switch-check.mjs --old <old-repo>. Used by: owner.
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NEW_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findBin(name) {
  for (const d of (process.env.PATH || '').split(':')) {
    if (!d) continue;
    const p = join(d, name);
    try { accessSync(p, constants.X_OK); if (statSync(p).isFile()) return d; } catch {}
  }
  return '';
}

function basePath() {
  return [...new Set([dirname(process.execPath), findBin('git'), '/usr/bin', '/bin'].filter(Boolean))].join(':');
}

function writeStub(dir, name, lines) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, ['#!/bin/sh', ...lines, 'exit 0'].join('\n') + '\n');
  chmodSync(file, 0o755);
  return file;
}

function seedHome(home, ver) {
  const cacheDir = join(home, '.claude/plugins/cache/pstack-claude/pstack', ver);
  mkdirSync(join(cacheDir, 'skills/poteto-mode/scripts'), { recursive: true });
  writeFileSync(join(cacheDir, 'skills/poteto-mode/scripts/check-playbooks.mjs'), 'console.log("ok");\n');
  writeFileSync(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'pstack@pstack-claude': [{ scope: 'user', version: ver, installPath: cacheDir }] },
  }));
  const agyPstack = join(home, '.gemini/config/plugins/pstack');
  mkdirSync(agyPstack, { recursive: true });
  writeFileSync(join(agyPstack, 'plugin.json'), JSON.stringify({ name: 'pstack', version: ver }));
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ 'orca-status': { PreInvocation: [{ command: 'orca-status' }] } }));
  const oc = join(home, '.config/opencode');
  mkdirSync(oc, { recursive: true });
  writeFileSync(join(oc, 'cli.json'), JSON.stringify({ plugins: ['./statusline'] }, null, 2) + '\n');
  writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ instructions: ['~/mine.md'], plugins: ['other@latest'] }, null, 2) + '\n');
  const userSkill = join(home, '.claude/skills/user-skill/SKILL.md');
  mkdirSync(dirname(userSkill), { recursive: true });
  writeFileSync(userSkill, '# user skill\n');
  const userNote = join(home, '.config/opencode/commands/user-note.md');
  mkdirSync(dirname(userNote), { recursive: true });
  writeFileSync(userNote, 'user note\n');
  const botDir = mkdirDir(home, '.orca/bots/demo-bot');
  writeFileSync(join(botDir, 'bank-bot.json'), JSON.stringify({ name: 'Demo Bot', repos: ['/repos/demo'], preset: 'cheap' }) + '\n');
}

/** @param {string} home @param {string} bank */
function seedLearnedSkills(home, bank) {
  const repo = join(home, 'work/proj');
  mkdirSync(repo, { recursive: true });
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env: { PATH: basePath(), HOME: home }, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  };
  for (const [scope, name] of [['global', 'learned-global'], ['proj', 'learned-repo']]) {
    const dir = mkdirDir(bank, `skills/${scope}/${name}`);
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: "Use when testing the switch."\nsource: src/a.ts\ncreated: 2026-01-01\n---\nbody\n`);
  }
  const group = mkdirDir(bank, 'groups/team');
  writeFileSync(join(group, 'group.json'), JSON.stringify({ repos: [repo], bots: [] }) + '\n');
  writeFileSync(join(group, 'guide.md'), '# Team\n');
  for (const dir of [repo, bank]) git(dir, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  symlinkSync(join(home, '.config/opencode'), join(mkdirDir(repo, '.claude/skills'), 'user-link'));
  return { repo, learned: [
    [join(home, '.claude/skills/learned-global'), join(bank, 'skills/global/learned-global')],
    [join(repo, '.claude/skills/learned-repo'), join(bank, 'skills/proj/learned-repo')],
  ] };
}

function snapshot(root) {
  /** @type {Record<string, string>} */
  const out = {};
  /** @param {string} rel */
  const walk = rel => {
    const dir = rel ? join(root, rel) : root;
    for (const name of readdirSync(dir).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const p = join(dir, name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) out[r] = `link:${readlinkSync(p)}`;
      else if (st.isDirectory()) { out[r] = 'dir'; walk(r); }
      else out[r] = `file:${createHash('sha256').update(readFileSync(p)).digest('hex')}`;
    }
  };
  walk('');
  return out;
}

function diff(before, after) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter(k => before[k] !== after[k]).map(k => ({ path: k, before: before[k], after: after[k] }));
}

function readlinkOr(path) {
  try { return lstatSync(path).isSymbolicLink() ? realpathSync(path) : ''; } catch { return ''; }
}

function checkAssertions(home, newRoot, oldRoot) {
  const failures = [];
  const real = (p, target, what) => {
    const got = readlinkOr(p);
    const want = realpathSync(target);
    if (got !== want) failures.push(`${what}: expected ${want}, got ${got || 'missing'}`);
  };
  const absent = (p, what) => {
    if (existsSync(p) || (() => { try { lstatSync(p); return true; } catch { return false; } })()) failures.push(`${what}: expected absent: ${p}`);
  };
  const file = (p, what) => {
    if (!existsSync(p)) failures.push(`${what}: expected file: ${p}`);
  };
  return { failures, real, absent, file, newRoot, oldRoot };
}

function main() {
  const args = process.argv.slice(2);
  const oldIdx = args.indexOf('--old');
  const oldArg = oldIdx >= 0 ? args[oldIdx + 1] : '';
  if (!oldArg) {
    console.error('usage: node tools/switch-check.mjs --old <old-repo> [--keep]');
    return 2;
  }
  const oldRoot = resolve(oldArg);
  const keep = args.includes('--keep');
  for (const [label, root] of [['old', oldRoot], ['new', NEW_ROOT]]) {
    for (const rel of ['bin/bank.mjs', 'prompts/pstack/version']) {
      if (!existsSync(join(root, rel))) {
        console.error(`switch-check: ${label} repo missing ${rel}: ${root}`);
        return 2;
      }
    }
  }
  const oldVer = readFileSync(join(oldRoot, 'prompts/pstack/version'), 'utf8').trim();
  const newVer = readFileSync(join(NEW_ROOT, 'prompts/pstack/version'), 'utf8').trim();
  if (oldVer !== newVer) {
    console.error(`switch-check: pstack versions differ (old ${oldVer}, new ${newVer})`);
    return 1;
  }

  const base = mkdtempSync(join(tmpdir(), 'bank-switch-'));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  const stubDir = join(base, 'stubs');
  writeStub(stubDir, 'claude', [
    '[ "$1 $2" = "plugin list" ] && echo "luna-bank@luna-bank" && exit 0',
    '[ "$1 $2 $3" = "plugin marketplace list" ] && echo "luna-bank" && exit 0',
  ]);
  writeStub(stubDir, 'agy', ['[ "$1 $2 $3" = "plugin list --json" ] && echo "[]" && exit 0']);
  const target = join(base, 'user-target');
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(mkdirDir(home, '.claude/skills'), 'foreign-link'));

  seedHome(home, newVer);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === 'string' && !/^(BANK_|ORCA_|XDG_|CLAUDE_CONFIG_DIR$|NODE_TEST_CONTEXT$)/.test(k)));
  env.HOME = home;
  env.MEMORY_BANK = join(home, 'bank');
  env.PATH = `${stubDir}:${basePath()}`;
  env.BANK_DEPENDENCY_FETCH = 'off';
  env.BANK_GIT_HOOKS_DIR = join(home, '.git-hooks');

  const { repo, learned } = seedLearnedSkills(home, env.MEMORY_BANK);

  const pluginSource = join(home, '.config/luna-bank/plugin-source');
  const stagedCurate = () => Object.keys(snapshot(pluginSource)).filter(rel => rel.includes('curate'));

  const EXPECTED_NEW_SETUP_CONFLICTS = ['conflict ~/.orca/bots/demo-bot/SOUL.md'];

  const step = (label, root, argv, cwd = base, allowedConflicts = []) => {
    const r = spawnSync(process.execPath, [join(root, 'bin/bank.mjs'), ...argv], { cwd, env, encoding: 'utf8' });
    const lines = (r.stdout || '').split('\n').map(l => l.trimEnd());
    const conflicts = lines.filter(l => l.startsWith('conflict '));
    const failures = lines.filter(l => l.startsWith('failed '));
    const checkOk = lines.includes('bank check: ok');
    const onlyAllowed = allowedConflicts.length > 0 &&
      r.status === 1 &&
      !r.error &&
      !r.stderr.trim() &&
      failures.length === 0 &&
      checkOk &&
      conflicts.length === allowedConflicts.length &&
      conflicts.every(c => allowedConflicts.includes(c));
    if (onlyAllowed) {
      console.log(`${label}: exit 1 (expected conflict: ${conflicts.join(', ')})`);
      return;
    }
    if (r.error || r.status !== 0) {
      console.error(`${label}: exit ${r.status ?? 'error'}`);
      if (r.error) console.error(r.error.message);
      if (r.stdout) console.error(r.stdout.trim());
      if (r.stderr) console.error(r.stderr.trim());
      throw new Error(`${label} failed`);
    }
    console.log(`${label}: exit 0`);
  };

  try {
    step('old setup', oldRoot, ['setup']);
    step('old skills-sync', oldRoot, ['skills-sync'], repo);
    const first = snapshot(home);
    const old = checkAssertions(home, NEW_ROOT, oldRoot);
    old.real(join(home, '.config/opencode/commands/curate.md'), join(oldRoot, 'prompts/commands/curate/SKILL.md'), 'old curate command');
    for (const [p, target] of learned) old.real(p, target, 'old learned skill link');
    const oldCurate = stagedCurate();
    if (!oldCurate.length) old.failures.push('old plugin-source: expected curate files');
    if (old.failures.length) throw new Error(old.failures.join('\n'));

    step('new setup', NEW_ROOT, ['setup'], base, EXPECTED_NEW_SETUP_CONFLICTS);
    const mid = checkAssertions(home, NEW_ROOT, oldRoot);
    mid.absent(join(home, '.config/opencode/commands/curate.md'), 'removed old command');
    mid.absent(join(home, '.claude/skills/curate'), 'removed old skill');
    mid.absent(join(home, '.claude/skills/audit-knowledge'), 'removed old audit skill');
    mid.absent(join(home, '.claude/agents/curate-extractor.md'), 'removed old claude agent');
    for (const rel of oldCurate) mid.absent(join(pluginSource, rel), 'removed old plugin-source file');
    if (stagedCurate().length) mid.failures.push(`new plugin-source: expected no curate files, found ${stagedCurate().join(', ')}`);
    for (const [p] of learned) mid.absent(p, 'removed learned skill link');
    mid.real(join(repo, '.claude/skills/user-link'), join(home, '.config/opencode'), 'user link in repo');
    mid.real(join(home, '.config/luna-bank/framework'), NEW_ROOT, 'framework link');
    mid.real(join(home, '.local/bin/bank'), join(NEW_ROOT, 'bin/bank.mjs'), 'bank binary link');
    mid.real(join(home, '.claude/CLAUDE.md'), join(NEW_ROOT, 'prompts/global/CLAUDE.md'), 'claude instructions link');
    mid.real(join(home, '.claude/skills/handoff'), join(NEW_ROOT, 'prompts/commands/handoff'), 'claude skill link');
    mid.real(join(home, '.config/opencode/plugins/memory-bank.js'), join(NEW_ROOT, 'adapters/opencode/bank.js'), 'opencode plugin link');
    mid.real(join(home, '.config/opencode/agents/implementer.md'), join(NEW_ROOT, 'prompts/agents/implementer.md'), 'opencode agent link');
    mid.real(join(home, '.gemini/config/skills/handoff'), join(NEW_ROOT, 'prompts/commands/handoff'), 'agy skill link');
    mid.file(join(home, '.claude/skills/user-skill/SKILL.md'), 'user skill');
    mid.file(join(home, '.config/opencode/commands/user-note.md'), 'user note');
    if (mid.failures.length) throw new Error(mid.failures.join('\n'));
    console.log('takeover and stale-link removal: ok');

    step('new uninstall', NEW_ROOT, ['uninstall']);
    const un = checkAssertions(home, NEW_ROOT, oldRoot);
    for (const [p, what] of [
      [join(home, '.local/bin/bank'), 'bank binary link'],
      [join(home, '.config/luna-bank/framework'), 'framework link'],
      [join(home, '.config/luna-bank/bank'), 'bank config link'],
      [pluginSource, 'plugin-source'],
      [join(home, '.claude/CLAUDE.md'), 'claude instructions link'],
      [join(home, '.claude/skills/handoff'), 'claude skill link'],
      [join(home, '.config/opencode/plugins/memory-bank.js'), 'opencode plugin link'],
      [join(home, '.config/opencode/agents/implementer.md'), 'opencode agent link'],
      [join(home, '.config/opencode/commands/handoff.md'), 'opencode command link'],
      [join(home, '.gemini/GEMINI.md'), 'agy instructions link'],
      [join(home, '.gemini/config/skills/handoff'), 'agy skill link'],
      [join(home, '.agents/playbooks/bank.md'), 'playbook link'],
    ]) un.absent(p, what);
    un.file(join(home, '.claude/skills/user-skill/SKILL.md'), 'user skill');
    un.file(join(home, '.config/opencode/commands/user-note.md'), 'user note');
    if (un.failures.length) throw new Error(un.failures.join('\n'));
    console.log('uninstall ownership and user files: ok');

    step('old setup (final)', oldRoot, ['setup']);
    step('old skills-sync (final)', oldRoot, ['skills-sync'], repo);
    const last = snapshot(home);
    const changes = diff(first, last);
    console.log(`snapshot: ${Object.keys(first).length} entries`);
    if (changes.length) {
      console.log(`differences: ${changes.length}`);
      for (const c of changes) console.log(`  ${c.path}: ${c.before ?? '(absent)'} -> ${c.after ?? '(absent)'}`);
      return 1;
    }
    console.log('differences: none');
    return 0;
  } catch (e) {
    console.error(`switch-check: ${e instanceof Error ? e.message : String(e)}`);
    if (keep) console.error(`kept: ${base}`);
    return 1;
  } finally {
    if (!keep) rmSync(base, { recursive: true, force: true });
  }
}

function mkdirDir(base, rel) {
  const d = join(base, rel);
  mkdirSync(d, { recursive: true });
  return d;
}

process.exit(main());
