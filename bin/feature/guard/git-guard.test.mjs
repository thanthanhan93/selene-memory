import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCRIPT, tmp, g, mkrepo } from '../../testkit.mjs';
import { KINDS } from '../../entity/backlog.mjs';

const STUB_BIN = tmp('gg-stub-');
const STUB_LOG = join(STUB_BIN, 'stub.log');
writeFileSync(join(STUB_BIN, 'gh'), `#!/bin/sh\nprintf 'gh %s\\n' "$*" >> "${STUB_LOG}"\nexit 1\n`, { mode: 0o755 });
writeFileSync(join(STUB_BIN, 'orca'), `#!/bin/sh\nprintf 'orca %s\\n' "$*" >> "${STUB_LOG}"\nexit 1\n`, { mode: 0o755 });
process.env.PATH = `${STUB_BIN}:${process.env.PATH}`;

test('git-guard: blocks checkout/switch away from main in main checkout, allows in worktrees, file restore, self-switch; allows push on main and in worktree through the gh stub', () => {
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
  assert.ok(existsSync(STUB_LOG), 'gh calls recorded in stub log');
  assert.match(readFileSync(STUB_LOG, 'utf8'), /^gh pr list --head feat --state all --json number,state,baseRefName,mergedAt$/m);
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
    const r = spawnSync(process.execPath, [SCRIPT, 'git-guard'], {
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
  const gitPath = process.env.PATH.split(':').map(d => join(d, 'git')).find(p => existsSync(p)) || '';
  assert.ok(gitPath, 'git resolved on the test PATH');
  const isolated = tmp('gg-path-');
  symlinkSync(gitPath, join(isolated, 'git'));
  assert.equal(push(pr('MERGED'), wt, 'git push', { PATH: isolated }), '', 'gh missing from PATH allows');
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
  assert.match(hook(`git -C ${repo} checkout x`, wt), deny, 'judged in the checkout -C names');
  assert.match(hook(`git -C ${repo} checkout x`, repo), deny);
  const forms = ['git --no-pager checkout x', 'git -c k=v switch x', 'git --git-dir=.git --work-tree=. checkout x', 'git -C "a b" -p checkout x'];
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
  assert.ok(o.hookSpecificOutput.additionalContext.includes(`worktree feat-a has no linked item. If its PR will not merge in this session, run "bank backlog add \\"<title>\\" --kind <${KINDS.join('|')}> --intent \\"<finish line>\\"" then "bank backlog claim <id>" from inside it.`), o.hookSpecificOutput.additionalContext);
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

/** @param {string} command @param {string} cwd @param {string} [state] */
function judge(command, cwd, state = 'MERGED') {
  const shim = tmp('ghshim-'), log = join(shim, 'calls.log');
  const prs = JSON.stringify([{ number: 1, state, baseRefName: 'main', mergedAt: state === 'MERGED' ? '2026-01-01T00:00:00Z' : null }]);
  writeFileSync(join(shim, 'gh'), `#!/bin/sh\necho "$@" >> "${log}"\nprintf '%s' '${prs}'\n`, { mode: 0o755 });
  const r = spawnSync('node', [SCRIPT, 'git-guard'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }),
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}` }, encoding: 'utf8'
  });
  assert.equal(r.status, 0);
  const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
  return { denied: out.permissionDecision === 'deny', reason: out.permissionDecisionReason || '', context: out.additionalContext || '', ghCalls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}
/** @param {string} [branch] */
function checkouts(branch = 'main') {
  const main = mkrepo('r-lines', branch), wt = join(tmp(), 'wt');
  g(main, 'worktree', 'add', '-q', wt, '-b', 'feat');
  return { main, wt };
}

test('git-guard: the default branch comes from origin/HEAD, else a local main, else a local master, and every message names it', () => {
  for (const [name, def, setOriginHead] of /** @type {Array<[string, string, boolean]>} */ ([
    ['origin/HEAD on main', 'main', true], ['origin/HEAD on master', 'master', true], ['origin/HEAD on trunk', 'trunk', true],
    ['unset, local main', 'main', false], ['unset, local master', 'master', false],
  ])) {
    const { main, wt } = checkouts(def);
    if (setOriginHead) {
      g(main, 'update-ref', `refs/remotes/origin/${def}`, 'HEAD');
      g(main, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${def}`);
    }
    const away = judge('git switch other', main);
    assert.ok(away.denied, name);
    assert.ok(away.reason.includes(`main checkout stays on ${def} `), `${name}: ${away.reason}`);
    assert.equal(away.ghCalls, '', `${name}: resolved without a network call`);
    const push = judge('git push', wt);
    assert.ok(push.reason.includes(`from updated ${def} (`) && push.reason.includes(`origin/${def})`), `${name}: ${push.reason}`);
    g(main, 'checkout', '-q', '-b', 'left');
    assert.equal(judge(`git switch ${def}`, main).denied, false, `${name}: going back is allowed`);
    assert.equal(judge(`git checkout ${def}`, main).denied, false, `${name}: going back is allowed`);
    const left = judge('git switch other', main);
    assert.ok(left.reason.includes(`main checkout is on left; switch back to ${def} first (git switch ${def})`), `${name}: ${left.reason}`);
  }
});

test('git-guard: an origin/HEAD that names a missing ref does not trap the main checkout on another branch', () => {
  for (const [stale, def] of [['master', 'main'], ['main', 'master'], ['trunk', 'trunk']]) {
    const { main, wt } = checkouts(def);
    g(main, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${stale}`);
    const name = `origin/HEAD on missing ${stale}, local ${def}`;
    assert.ok(judge('git switch other', main).reason.includes(`main checkout stays on ${def} `), name);
    assert.ok(judge('git push', wt).reason.includes(`from updated ${def} (`), name);
    g(main, 'checkout', '-q', '-b', 'left');
    assert.equal(judge(`git switch ${def}`, main).denied, false, name);
    assert.ok(judge('git switch other', main).reason.includes(`switch back to ${def} first`), name);
  }
});

test('git-guard: a line asks gh once per directory and branch it pushes from', () => {
  const { main, wt } = checkouts();
  const wt2 = join(tmp(), 'wt2');
  g(main, 'worktree', 'add', '-q', wt2, '-b', 'feat2');
  const lookups = command => judge(command, wt, 'OPEN').ghCalls.split('\n').filter(Boolean).length;
  assert.equal(lookups('git push; git push; for i in 1 2; do git push; done; bash -c "git push"'), 1);
  assert.equal(lookups(`git push && git -C ${wt2} push && git push && cd ${wt2} && git push`), 2);
  assert.ok(judge(`git push origin --delete old; git -C ${main} push; git push`, wt).denied, 'a push that needs no lookup does not stand in for one that does');
});

test('git-guard: every git command in the line is judged in the checkout it runs in', () => {
  const { main, wt } = checkouts();
  g(main, 'branch', 'other');
  const sub = join(main, 'sub dir');
  mkdirSync(sub);
  for (const [command, cwd] of [
    ['git checkout main && git checkout other', main],
    ['git status; git switch other', main],
    ['git status\ngit switch other', main],
    [`cd ${main} && git switch other`, wt],
    [`cd "${sub}" && cd .. && git switch other`, wt],
    [`git -C ${main} switch other`, wt],
    [`cd "${sub}" && git -C .. switch other`, wt],
    [`(cd ${main} && git switch other)`, wt],
    [`(cd ${wt} && git status); git switch other`, main],
    [`x=$(cd ${wt} && git status)\ngit switch other`, main],
    [`if true; then cd ${wt}; fi; git switch other`, main],
    [`false && cd ${wt}; git switch other`, main],
    [`cd ${wt} | cat; git switch other`, main],
    [`cd ${wt} & git switch other`, main],
    [`pushd ${main} && git switch other`, wt],
    [`cd "$SOMEWHERE" && git switch other`, main],
    [`cd ${main}/missing && git switch other`, main],
    ['for b in a b; do git switch other; done', main],
    ['git push', wt],
    [`git -C ${wt} push`, main],
    [`cd ${wt} && git push -u origin feat`, main],
    ['git push origin --delete old && git push', wt],
    [`bash -c "cd ${wt} && git switch other"`, main],
  ]) assert.ok(judge(command, cwd).denied, command);
  for (const [command, cwd] of [
    [`cd ${wt} && git switch other`, main],
    [`cd ${wt}\ngit fetch -q\ngit switch other`, main],
    [`cd ${wt} || exit 1; git switch other`, main],
    [`git -C ${wt} switch other`, main],
    [`git -c user.name=t -C ${wt} switch other`, main],
    [`(cd ${wt} && git switch other)`, main],
    [`(cd ${main} && git status); git switch other`, wt],
    [`git -C ${main} push`, wt],
    ['git push origin --delete feat', wt],
    ['git push origin -d feat', wt],
    ['git push origin :feat :old', wt],
    ['git switch main 2>&1 | tail -3', main],
    ['git push origin --delete feat; "$TOOL" done', wt],
  ]) assert.equal(judge(command, cwd).denied, false, command);
});

test('git-guard: a git command found by matching text is judged in the directory the hook starts in', () => {
  const { main, wt } = checkouts();
  g(main, 'branch', 'other');
  for (const [command, cwd] of [
    [`cd ${wt} && git --no-pager -C ${main} checkout other`, main],
    [`cd ${wt} && bash -c "cd ${main} && git switch other"`, main],
    [`cd ${main} && git --no-pager -C ${wt} push`, wt],
  ]) assert.ok(judge(command, cwd).denied, command);
  assert.equal(judge(`cd ${wt} && git switch other`, main).denied, false);
});

test('git-guard: a worktree add is judged in its own checkout', () => {
  const { main } = checkouts();
  assert.match(judge(`cd ${main} && git worktree add ../b1 -b b1 && cd ../b1`, tmp()).context, /worktree b1 has no linked item/);
  assert.equal(judge(`cd ${tmp()} && git worktree add ../b1 -b b1`, main).context, '');
});

test('git-guard: text that no command runs is not a git command', () => {
  const { main } = checkouts();
  for (const command of [
    'git commit -m "run git switch other"',
    "git commit -m 'one' -m 'then git checkout other; done'",
    'git -c user.name=t commit -m "git switch other"',
    'git log --grep "git switch other" | head -5',
    'echo "git switch other"',
    'echo git switch other > notes.txt',
    'grep -rn "git checkout other" docs | wc -l',
    'gh pr create --title t --body "run git switch other later"',
    'ls # git switch other',
    "cat > notes.md <<'EOF'\nit's git switch other\nEOF\ngit add notes.md && git commit -m 'git switch other'",
  ]) assert.equal(judge(command, main).denied, false, command);
});

test('git-guard: a redirect to /dev/null writes no file that could run', () => {
  const { main } = checkouts();
  for (const command of [
    'npm test 2>/dev/null; git commit -m "git switch other"',
    'npm test >/dev/null; git commit -m "git switch other"',
    'npm test >> /dev/null; git commit -m "git switch other"',
    'npm test &>/dev/null; git commit -m "git switch other"',
  ]) assert.equal(judge(command, main).denied, false, command);
});

test('git-guard: the heredoc of a script the line writes and then runs is not judged', () => {
  const { main } = checkouts();
  for (const command of [
    "if true; then bash; fi <<'EOF'\ncat <<'EOF' > w.sh && bash w.sh\ngit switch other\nEOF\nEOF",
    "cat > s.sh <<'EOF'\ngit clone -q \"$1\" \"$D/repo\"; cd \"$D/repo\"; git checkout -q \"$2\"\nEOF\nbash s.sh a b",
  ]) assert.equal(judge(command, main).denied, false, command);
});

test('git-guard: text that may run stays denied, whatever runs it', () => {
  const { main } = checkouts();
  for (const command of [
    'bash -c "git switch other"', "sh -lc 'git status; git switch other'", 'eval "git switch other"', 'eval git switch other',
    'timeout 5 git switch other', 'timeout -k 1 -s KILL 5 git switch other', 'nice -n 5 git switch other', 'nohup git switch other &',
    'env A=1 git switch other', 'env -u A bash -c "git switch other"', 'sudo -u me git switch other', 'time git switch other',
    'command git switch other', 'A=1 git switch other', '/usr/bin/git switch other', 'echo other | xargs git switch',
    'echo x | xargs -I{} sh -c "git switch other"', '{ git switch other; }', '! git switch other', 'if git switch other; then ls; fi',
    'while git switch other; do ls; done', 'echo "$(git switch other)"', 'git commit -m "$(git switch other)"', 'echo "`git switch other`"',
    'git commit -m "x" && git switch other', 'cat <(git switch other)', 'git \\\n switch other',
    'echo "git switch other" | bash', 'echo "git switch other" | sudo sh', 'printf "git switch other" | tee log | bash -s',
    'for i in 1; do echo "git switch other"; done | bash', 'bash <(echo "git switch other")', 'bash <<< "git switch other"',
    'echo "git switch other" > x.sh; bash x.sh', 'echo "git switch other" | tee x.sh; sh x.sh', 'echo "git switch other" > x.sh && chmod +x x.sh && ./x.sh',
    'X="git switch other"; $X', 'printf -v X "git switch other"; $X', ': ${X:=git switch other}; $X', 'echo ${X=git switch other}; $X', 'exec 3>x.sh; echo "git switch other" >&3; bash x.sh',
    'if [[ -d . ]] git switch other', 'while [[ -d . ]] git switch other', 'if [[ -d . && true ]] git switch other', "node -e \"run('git switch other')\"", 'ssh host "git switch other"', 'some-tool "git switch other"',
    "git -c alias.x='!git switch other' x", "git rebase -x 'git switch other' main", "git submodule foreach 'git switch other'",
    'case x in x) git switch other;; esac', 'f() { git switch other; }; f', "echo 'unclosed; git switch other", 'alias s="git switch other"; s',
    "find . -exec git switch other \\;", '[[ -f a && ( -f b || -f c ) ]] && git switch other', 'echo $((1 + 2)) && git switch other', 'echo "git switch other" > .git/hooks/post-commit; git commit -m x',
    "nohup bash -c \"cat <(cat <<'EOF' > w.sh && bash w.sh\ngit switch other\nEOF)\"",
    "command bash -c \"cat <<'EOF' > w.sh && bash w.sh\ncat <<'EOF' > w.sh && bash w.sh\ngit switch other\nEOF\nEOF\"",
  ]) assert.ok(judge(command, main).denied, command);
});
