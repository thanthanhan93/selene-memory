import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCRIPT, tmp, g, mkrepo } from '../../testkit.mjs';
import { KINDS } from '../../entity/backlog.mjs';

test('git-guard: blocks checkout/switch away from main in main checkout, allows in worktrees, file restore, self-switch; allows push on main and in worktree without gh stub', () => {
  const repo = mkrepo('r', 'main');
  const wt = join(tmp(), 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');
  /** @param {string | Record<string, unknown>} input */
  const gg = input => spawnSync('node', [SCRIPT, 'git-guard'], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
  /** @param {string} command @param {string} [cwd] @param {string} [tool_name] */
  const hook = (command, cwd = repo, tool_name = 'Bash') => {
    const r = gg({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  /** @param {string} stdout @param {RegExp} [pat] */
  const isDeny = (stdout, pat) => {
    const o = JSON.parse(stdout);
    assert.equal(o.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny');
    if (pat) assert.match(o.hookSpecificOutput?.permissionDecisionReason, pat);
  };
  assert.equal(hook('git checkout feat', repo, 'Edit'), '');
  isDeny(hook('git checkout feat', repo), /main checkout stays on main/);
  assert.equal(hook('git checkout -- f.txt', repo), '');
  assert.equal(hook('git switch main', repo), '');
  isDeny(hook('git checkout -b x', repo), /main checkout stays on main/);
  assert.equal(hook('git checkout other', wt), '');
  assert.equal(hook('ls', repo), '');
  const bad = gg('{bad json');
  assert.equal(bad.status, 0); assert.equal(bad.stdout, '');
  assert.equal(hook('git push', repo), '');
  assert.equal(hook('git push', wt), '');
  isDeny(hook('echo hi && git switch feat', repo), /main checkout stays on main/);
});

test('git-guard: main checkout left on another branch may switch back to main, every other switch or create stays denied', () => {
  const repo = mkrepo('r-left', 'main');
  /** @param {string} command */
  const hook = command => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  /** @param {string} stdout @param {RegExp} pat */
  const isDeny = (stdout, pat) => {
    const o = JSON.parse(stdout);
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(o.hookSpecificOutput?.permissionDecisionReason, pat);
  };
  isDeny(hook('git checkout feat'), /main checkout stays on main/);
  g(repo, 'checkout', '-q', '-b', 'left');
  assert.equal(hook('git checkout main'), '');
  assert.equal(hook('git switch main'), '');
  isDeny(hook('git checkout other'), /switch back to main/);
  isDeny(hook('git switch other'), /switch back to main/);
  isDeny(hook('git checkout -b x'), /switch back to main/);
  isDeny(hook('git switch -c main'), /switch back to main/);
  isDeny(hook('git checkout -B main'), /switch back to main/);
  isDeny(hook('git switch --force-create main'), /switch back to main/);
  isDeny(hook('git switch --create y'), /switch back to main/);
});

test('git-guard: push is denied only when gh lists a MERGED PR and no OPEN one; gh failure allows', () => {
  const repo = mkrepo('r-merged', 'main');
  const wt = join(tmp(), 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');
  const dash = join(tmp(), 'wt-dash');
  g(repo, 'worktree', 'add', '-q', dash, '-b', 'tmpd');
  g(repo, 'update-ref', 'refs/heads/-dash', 'tmpd');
  g(dash, 'symbolic-ref', 'HEAD', 'refs/heads/-dash');
  const shim = tmp('ghshim-'), argsLog = join(shim, 'args.log');
  writeFileSync(join(shim, 'gh'), `#!/bin/sh\necho "$@" >> "${argsLog}"\nprintf '%s' "$GH_JSON"\n`, { mode: 0o755 });
  /** @param {...string} states */
  const pr = (...states) => JSON.stringify(states.map((state, i) => ({ number: i + 1, state, baseRefName: 'main', mergedAt: state === 'MERGED' ? '2026-11-01T00:00:00Z' : null })));
  /** @param {string} json @param {string} cwd @param {string} [command] @param {Record<string, string>} [env] */
  const push = (json, cwd, command = 'git push', env = {}) => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }),
      env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, GH_JSON: json, ...env },
      encoding: 'utf8'
    });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const out = push(pr('MERGED'), wt);
  assert.match(readFileSync(argsLog, 'utf8'), /^pr list --head feat --state all --json number,state,baseRefName,mergedAt$/m);
  const o = JSON.parse(out);
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /PR for feat is merged/);
  assert.equal(push(pr('OPEN'), wt), '');
  assert.equal(push(pr('MERGED', 'OPEN'), wt), '', 'a newer open PR on the same head allows');
  assert.notEqual(push(pr('MERGED', 'CLOSED'), wt), '', 'merged plus closed, no open: denies (changed from allow)');
  assert.equal(push('not json', wt), '', 'gh failure allows');
  assert.equal(push(pr('MERGED'), repo), '', 'main branch is never gh-checked');
  assert.equal(push(pr('MERGED'), wt, 'git push', { PATH: dirname(process.execPath) + ':/usr/bin:/bin' }), '', 'gh missing from PATH allows');
  rmSync(argsLog, { force: true });
  assert.equal(push(pr('MERGED'), dash), '', 'branch starting with - allows');
  assert.equal(existsSync(argsLog), false, 'branch starting with - never spawns gh');
});

test('git-guard: git global options before the verb do not bypass the deny', () => {
  const repo = mkrepo('r-gopt', 'main');
  const wt = join(tmp(), 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat');
  /** @param {string} command @param {string} cwd */
  const hook = (command, cwd) => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const deny = /main checkout stays on main/;
  const forms = [`git -C ${repo} checkout x`, 'git --no-pager checkout x', 'git -c k=v switch x', 'git --git-dir=.git --work-tree=. checkout x', 'git -C "a b" -p checkout x'];
  for (const c of forms) {
    const o = JSON.parse(hook(c, repo) || '{}');
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny', c);
    assert.match(o.hookSpecificOutput.permissionDecisionReason, deny, c);
    assert.equal(hook(c, wt), '', `worktree free: ${c}`);
  }
  assert.equal(hook('git -C x status', repo), '');
  assert.equal(hook('git status -C x', repo), '');
  assert.equal(hook('git --no-pager log --grep checkout', repo), '');
});

test('git-guard: worktree add reminds on unclaimed branch, silent when a claim matches; deny paths untouched', () => {
  const bank = tmp(), repo = mkrepo('wt-proj'), bd = join(bank, 'work', 'wt-proj', 'backlog');
  /** @param {string} command @param {string} [cwd] */
  const gg = (command, cwd = repo) => { const r = spawnSync('node', [SCRIPT, 'git-guard'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), env: { ...process.env, MEMORY_BANK: bank }, encoding: 'utf8' }); assert.equal(r.status, 0); return r.stdout; };
  const o = JSON.parse(gg('git worktree add .worktrees/feat-a -b feat-a'));
  assert.equal(o.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.ok(o.hookSpecificOutput.additionalContext.includes(`worktree feat-a has no linked item. If its PR will not merge in this session, run "node bin/bank.mjs backlog add \\"<title>\\" --kind <${KINDS.join('|')}> --intent \\"<finish line>\\"" then "node bin/bank.mjs backlog claim <id>" from inside it.`), o.hookSpecificOutput.additionalContext);
  assert.doesNotMatch(o.hookSpecificOutput.additionalContext, /discuss|spec/);
  assert.equal(o.hookSpecificOutput.permissionDecision, undefined, 'reminder, not a deny');
  assert.match(JSON.parse(gg('git worktree add ../somewhere -B feat-b')).hookSpecificOutput.additionalContext, /worktree feat-b has no linked item/);
  mkdirSync(bd, { recursive: true });
  writeFileSync(join(bd, 'feat-a.md'), '---\n---\n# feat a\n');
  writeFileSync(join(bd, 'feat-a.claim'), 'feat-a\n');
  assert.equal(gg('git worktree add .worktrees/feat-a -b feat-a'), '', 'open claim matching the branch silences it');
  writeFileSync(join(bd, 'feat-c.claim'), 'feat-c\n');
  assert.match(JSON.parse(gg('git worktree add .worktrees/x -b feat-c')).hookSpecificOutput.additionalContext, /feat-c has no linked item/);
  assert.equal(gg('git worktree add .worktrees/y -b y', tmp()), '', 'non-git cwd skips silently');
  assert.equal(JSON.parse(gg('git checkout other')).hookSpecificOutput.permissionDecision, 'deny', 'deny path untouched');
});

test('git-guard: resolves project name inside a git submodule', () => {
  const bank = tmp(), root = tmp('submod-');
  const gitdir = join(root, 'repo', '.git', 'modules', 'my-submod.git');
  mkdirSync(gitdir, { recursive: true });
  const worktree = join(root, 'subwork');
  mkdirSync(worktree);
  /** @param {string} d @param {...string} a */
  const gitRun = (d, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' });
  gitRun(gitdir, 'init', '--bare', '-q');
  writeFileSync(join(gitdir, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tworktree = ' + worktree + '\n');
  writeFileSync(join(worktree, '.git'), 'gitdir: ' + gitdir + '\n');

  /** @param {string} command */
  const gg = command => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: worktree }),
      env: { ...process.env, MEMORY_BANK: bank },
      encoding: 'utf8'
    });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const subBd = join(bank, 'work', 'my-submod.git', 'backlog');
  mkdirSync(subBd, { recursive: true });
  writeFileSync(join(subBd, 'feat-sub.md'), '---\n---\n# feat sub\n');
  writeFileSync(join(subBd, 'feat-sub.claim'), 'feat-sub\n');
  assert.equal(gg('git worktree add .worktrees/feat-sub -b feat-sub'), '', 'open claim under submodule project silences reminder');
});

test('git-guard: denies the previous-branch dash form in the main checkout; heredoc body text is not a command', () => {
  const repo = mkrepo('r-dash', 'main');
  /** @param {string} command */
  const hook = command => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  for (const c of ['git checkout -', 'git switch -', 'git checkout - && ls']) {
    assert.equal(JSON.parse(hook(c)).hookSpecificOutput?.permissionDecision, 'deny', c);
  }
  assert.equal(hook('git checkout -- f.txt'), '');
  assert.equal(hook('cat <<EOF\ngit checkout feat\nEOF'), '');
  assert.equal(hook("cat <<'EOF'\nreply: git switch -\nEOF\nls"), '');
  assert.equal(hook('cat <<-EOF\n\tgit checkout feat\n\tEOF'), '');
  assert.equal(JSON.parse(hook('cat <<EOF\nx\nEOF\ngit checkout feat')).hookSpecificOutput?.permissionDecision, 'deny');
});

test('git-guard: a heredoc fed to a shell is matched as commands; << inside quotes starts no heredoc', () => {
  const repo = mkrepo('r-heredoc', 'main');
  /** @param {string} command */
  const decision = command => {
    const r = spawnSync('node', [SCRIPT, 'git-guard'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision : '';
  };
  for (const c of [
    "cat <<'EOF' | bash\ngit checkout feat\nEOF",
    'bash <<EOF\ngit checkout feat\nEOF',
    'cat <<EOF | sh\ngit checkout feat\nEOF',
    'cat <<-EOF | bash -s\n\tgit checkout feat\n\tEOF',
    "/bin/bash <<'EOF'\ngit checkout feat\nEOF",
    'zsh -s <<EOF\necho hi\ngit checkout feat\nEOF\nls',
    'echo "a <<EOF"\ngit checkout feat',
    "echo 'a <<EOF'\ngit checkout feat",
    'echo "<<EOF"\ngit checkout feat',
    'git commit -m "see <<EOF"\ngit checkout feat',
    'echo "a\nb <<EOF\nc"\ngit checkout feat',
    'echo "x \\" <<EOF"\ngit checkout feat',
    'echo "q" && cat <<EOF\nbody\nEOF\ngit checkout feat',
    "bash -c \"$(cat <<'EOF'\ngit checkout feat\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"\ngit checkout feat",
  ]) assert.equal(decision(c), 'deny', c);
  for (const c of [
    'cat <<EOF\ngit checkout feat\nEOF',
    'python3 - <<EOF\ngit checkout feat\nEOF',
    'ssh host <<EOF\ngit checkout feat\nEOF',
    'cat bashrc.txt <<EOF\ngit checkout feat\nEOF',
    'echo bash <<EOF\ngit checkout feat\nEOF',
    'bashful <<EOF\ngit checkout feat\nEOF',
    'echo "q" && cat <<EOF\ngit checkout feat\nEOF',
    'cat <<<"x"\nls',
    "git commit -m \"$(cat <<'EOF'\nfix: avoid git checkout feat in main\nEOF\n)\"",
    "gh pr create --title t --body \"$(cat <<'EOF'\nrun git checkout feat later\nEOF\n)\"",
    "git commit -m \"`cat <<'EOF'\ngit checkout feat\nEOF\n`\"",
  ]) assert.equal(decision(c), '', c);
});
