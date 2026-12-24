import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, mkrepo, g, mkbank, spawnBank } from '../../testkit.mjs';
import { today as localToday } from '../../infra/time.mjs';
import { readActions } from '../../entity/action-ledger.mjs';
import { linkText } from '../../entity/backlog.mjs';

function mkBin() {
  const bin = join(tmp(), 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh',
    'echo "$PWD $@" >> "$GH_LOG"',
    'if [ "$1" = pr ] && [ "$2" = list ]; then printf "%s" "$GH_PR";',
    'elif [ "$1" = pr ] && [ "$2" = view ]; then printf "%s" "$GH_PR_VIEW";',
    'else printf "%s" "$GH_REPO"; fi',
    '',
  ].join('\n'), { mode: 0o755 });
  chmodSync(join(bin, 'gh'), 0o755);
  return bin;
}

/** @param {string} bank @param {string} cwd @param {string} bin @param {string[]} args @param {Record<string, string>} [extra] */
const runB = (bank, cwd, bin, args, extra = {}) =>
  spawnBank(args, { cwd, env: { ...process.env, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ...extra } });

/** @param {string} repo */
function addOrigin(repo) {
  const remote = join(tmp(), 'remote.git');
  mkdirSync(remote);
  g(remote, 'init', '-q', '--bare', '-b', 'main');
  g(repo, 'remote', 'add', 'origin', remote);
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  return remote;
}

test('end to end: add, start, verbs, open PR sync, merged PR sync to done with ledger rows', () => {
  const bank = mkbank();
  const repo = mkrepo('e2e-proj', 'main');
  addOrigin(repo);
  const bin = mkBin();
  const ghLog = join(tmp(), 'gh.log');
  const base = { GH_LOG: ghLog };
  const run = (...args) => runB(bank, repo, bin, ['backlog', ...args], base);

  const add = run('add', 'Ship ledger', '--kind', 'feat', '--id', 'ticket-one', '--intent', 'ticket goes end to end');
  assert.equal(add.status, 0, add.stderr);
  assert.equal(add.stdout.trim(), 'ticket-one');
  const itemFile = join(bank, 'work', 'e2e-proj', 'backlog', 'ticket-one.md');
  assert.match(readFileSync(itemFile, 'utf8'), /^key: EP-1$/m);

  const start = run('start', 'ticket-one', '--assignee', 'agent-1');
  assert.equal(start.status, 0, start.stderr);
  const wt = join(repo, '.worktrees', 'ticket-one');
  assert.equal(start.stdout.trim().split('\n').at(-1), wt);
  assert.ok(existsSync(wt));
  assert.equal(g(wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'ticket-one');
  assert.match(readFileSync(join(bank, 'work/e2e-proj/backlog/ticket-one.claim'), 'utf8'), /^ticket-one$/m);

  const assign = run('assign', 'ticket-one', 'agent-2', '--reason', 'taking over');
  assert.equal(assign.status, 0, assign.stderr);
  assert.match(assign.stdout, /ticket-one: assignee agent-1 -> agent-2: taking over/);

  const status = run('status', 'ticket-one', 'review');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /ticket-one: running -> review/);

  assert.equal(run('todo', 'ticket-one', '--add', 'write test').status, 0);
  const shownOpen = run('show', 'ticket-one');
  assert.equal(shownOpen.status, 0, shownOpen.stderr);
  assert.match(shownOpen.stdout, /^1\. \[ \] write test$/m);
  assert.equal(run('todo', 'ticket-one', '--replace', '1', 'write tests').status, 0);
  assert.equal(run('todo', 'ticket-one', '--done', '1').status, 0);
  assert.match(readFileSync(itemFile, 'utf8'), /^- \[x\] write tests$/m);

  const comment = run('comment', 'ticket-one', 'hello', '--by', 'lead');
  assert.equal(comment.status, 0, comment.stderr);
  assert.match(comment.stdout, /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} lead: hello$/m);

  assert.equal(run('tag', 'add', 'ticket-one', 'urgent').status, 0);
  const show = run('show', 'ticket-one');
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /^# EP-1 Ship ledger$/m);
  assert.match(show.stdout, /^Intent: ticket goes end to end$/m);
  assert.match(show.stdout, /^tags: urgent$/m);
  assert.match(show.stdout, /lead: hello/);

  const list = run('list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^- EP-1 Ship ledger \[feat\] \[review\] @agent-2 ticket-one$/m);

  const ghBase = {
    GH_REPO: JSON.stringify({ defaultBranchRef: { name: 'main' } }),
  };
  const open = runB(bank, repo, bin, ['backlog', 'sync'], {
    ...base, ...ghBase,
    GH_PR: JSON.stringify([{ number: 9, state: 'OPEN', baseRefName: 'main', mergedAt: null }]),
    GH_PR_VIEW: JSON.stringify({
      headRefOid: 'deadbeef',
      commits: [{ committedDate: '2026-12-07T10:00:00Z' }],
      statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-07T10:03:00Z' }],
    }),
  });
  assert.equal(open.status, 0, open.stderr);
  const cache = JSON.parse(readFileSync(join(bank, '.cache', 'backlog-sync.json'), 'utf8'));
  assert.equal(cache['e2e-proj/ticket-one'].pr, 9);
  assert.equal(cache['e2e-proj/ticket-one'].prState, 'OPEN');
  assert.equal(cache['e2e-proj/ticket-one'].ci.state, 'green');
  const listedOpen = run('list');
  assert.match(listedOpen.stdout, /PR 9/);

  const mergedAt = new Date(Date.now() + 60000).toISOString();
  const mergedDate = localToday(new Date(mergedAt));
  const merged = runB(bank, repo, bin, ['backlog', 'sync'], {
    ...base, ...ghBase,
    GH_PR: JSON.stringify([{ number: 7, state: 'MERGED', baseRefName: 'main', mergedAt }]),
  });
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(merged.stdout.trim(), `moved ticket-one: PR 7 merged ${mergedDate}, 0 open Todo lines left`);
  assert.equal(existsSync(itemFile), false);
  assert.equal(existsSync(join(bank, 'work/e2e-proj/backlog/ticket-one.claim')), false);
  const doneFile = join(bank, 'work/e2e-proj/backlog/done', `ticket-one-${localToday()}.md`);
  const done = readFileSync(doneFile, 'utf8');
  assert.match(done, /^status: done$/m);
  assert.ok(done.endsWith(`\nDone: PR 7 merged ${mergedDate}, branch ticket-one\n`), done);

  const rows = readActions({ project: 'e2e-proj', bank });
  assert.deepEqual(rows.map(r => [r.action, r.item]), [
    ['backlog:add', 'ticket-one'],
    ['backlog:claim', 'ticket-one'],
    ['backlog:assign', 'ticket-one'],
    ['backlog:status', 'ticket-one'],
    ['backlog:assign', 'ticket-one'],
    ['backlog:status', 'ticket-one'],
    ['merge', 'ticket-one'],
  ]);
  const mergeRow = rows.at(-1);
  assert.equal(mergeRow.branch, 'ticket-one');
  assert.equal(mergeRow.detail, `PR 7 merged ${mergedDate}`);
});

test('claim: refused in main checkout, succeeds from a linked worktree, warns on branch name, refuses a taken link', () => {
  const bank = mkbank();
  const repo = mkrepo('claim-proj', 'main');
  const bin = mkBin();
  const run = (cwd, ...args) => runB(bank, cwd, bin, ['backlog', ...args]);
  assert.equal(run(repo, 'add', 'Claim one', '--kind', 'feat', '--id', 'claim-one', '--intent', 'claim works').status, 0);
  assert.equal(run(repo, 'add', 'Claim two', '--kind', 'feat', '--id', 'claim-two', '--intent', 'claim works').status, 0);

  const refused = run(repo, 'claim', 'claim-one');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /main checkout refused/);

  const wt = join(repo, '.worktrees', 'claim-one');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'claim-one');
  const claimed = run(wt, 'claim', 'claim-one');
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(claimed.stdout.trim(), 'claimed claim-one by claim-one');
  const link = readFileSync(join(bank, 'work/claim-proj/backlog/claim-one.claim'), 'utf8');
  const lines = link.trimEnd().split('\n');
  assert.equal(lines[0], 'claim-one');
  assert.match(lines[1], /^checkout: /);
  assert.match(lines[2], /^linked: /);
  const again = run(wt, 'claim', 'claim-one');
  assert.equal(again.status, 0);
  assert.equal(again.stdout.trim(), 'claimed claim-one by claim-one');

  const wtOther = join(repo, '.worktrees', 'other');
  g(repo, 'worktree', 'add', '-q', wtOther, '-b', 'other');
  const other = run(wtOther, 'claim', 'claim-two');
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stderr, /warning: claim-two: branch 'other' is not 'claim-two'/);
  const wtThird = join(repo, '.worktrees', 'third');
  g(repo, 'worktree', 'add', '-q', wtThird, '-b', 'third');
  const taken = run(wtThird, 'claim', 'claim-two');
  assert.equal(taken.status, 1);
  assert.equal(taken.stdout.trim(), 'claim-two taken by other');
});

test('release and drop: own branch succeeds, another branch refused unless --force, drop removes file and claim', () => {
  const bank = mkbank();
  const repo = mkrepo('drop-proj', 'main');
  const bin = mkBin();
  const run = (cwd, ...args) => runB(bank, cwd, bin, ['backlog', ...args]);
  assert.equal(run(repo, 'add', 'Drop one', '--kind', 'chore', '--id', 'drop-one', '--intent', 'releases').status, 0);
  const wt = join(repo, '.worktrees', 'drop-one');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'drop-one');
  assert.equal(run(wt, 'claim', 'drop-one').status, 0);

  const takenRelease = run(repo, 'release', 'drop-one');
  assert.equal(takenRelease.status, 1);
  assert.match(takenRelease.stdout, /drop-one taken by drop-one; --force only if that branch is gone/);
  const released = run(wt, 'release', 'drop-one');
  assert.equal(released.status, 0, released.stderr);
  assert.equal(released.stdout.trim(), 'released drop-one (drop-one)');
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.claim')), false);

  assert.equal(run(wt, 'claim', 'drop-one').status, 0);
  const takenDrop = run(repo, 'drop', 'drop-one');
  assert.equal(takenDrop.status, 1);
  assert.match(takenDrop.stdout, /drop-one taken by drop-one; --force only if that branch is gone/);
  const dropped = run(wt, 'drop', 'drop-one');
  assert.equal(dropped.status, 0, dropped.stderr);
  assert.equal(dropped.stdout.trim(), 'dropped drop-one (drop-one)');
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.md')), false);
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.claim')), false);
  const unknown = run(repo, 'drop', 'drop-one');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown item drop-one/);
  const row = readActions({ project: 'drop-proj', bank }).find(r => r.action === 'backlog:drop');
  assert.equal(row?.item, 'drop-one');
});

test('done by hand: evidence required, taken link and open children refused, child then parent close; fix warning', () => {
  const bank = mkbank();
  const repo = mkrepo('done-proj', 'main');
  const bin = mkBin();
  const run = (...args) => runB(bank, repo, bin, ['backlog', ...args]);
  assert.equal(run('add', 'Parent item', '--kind', 'feat', '--id', 'parent-item', '--intent', 'parent goal').status, 0);
  assert.equal(run('add', 'Child item', '--kind', 'fix', '--id', 'child-item', '--parent', 'parent-item', '--intent', 'child goal').status, 0);
  const parentTxt = readFileSync(join(bank, 'work/done-proj/backlog/parent-item.md'), 'utf8');
  assert.match(parentTxt, /^color: teal$/m);

  const noEvidence = run('done', 'child-item', '--evidence');
  assert.equal(noEvidence.status, 2);
  assert.match(noEvidence.stderr, /--evidence needs a path/);

  assert.equal(run('claim', 'child-item', '--branch', 'other', '--checkout', repo).status, 0);
  const taken = run('done', 'child-item', '--evidence', 'ok');
  assert.equal(taken.status, 1);
  assert.match(taken.stdout, /child-item taken by other; --force only if that branch is gone/);
  assert.equal(run('release', 'child-item', '--force').status, 0);

  const parentBlocked = run('done', 'parent-item', '--evidence', 'ok');
  assert.equal(parentBlocked.status, 1);
  assert.match(parentBlocked.stdout, /parent-item has open children: child-item; close them first or --force/);

  const childDone = run('done', 'child-item', '--evidence', 'ok');
  assert.equal(childDone.status, 0, childDone.stderr);
  assert.match(childDone.stderr, /warn: child-item is kind fix and closes without Cause: and catchable: yes\|no/);
  assert.match(childDone.stdout, /^done child-item -> done\/child-item-\d{4}-\d{2}-\d{2}\.md$/m);
  assert.match(childDone.stdout, /reminder: update the session log/);
  const doneFile = join(bank, 'work/done-proj/backlog/done', `child-item-${localToday()}.md`);
  assert.match(readFileSync(doneFile, 'utf8'), /^Done: ok$/m);

  assert.equal(run('done', 'child-item', '--evidence', 'ok').status, 2);
  const parentDone = run('done', 'parent-item', '--evidence', 'ok');
  assert.equal(parentDone.status, 0, parentDone.stderr);
  assert.equal(existsSync(join(bank, 'work/done-proj/backlog/parent-item.md')), false);
  const rows = readActions({ project: 'done-proj', bank }).filter(r => r.action === 'backlog:done');
  assert.deepEqual(rows.map(r => r.item), ['child-item', 'parent-item']);
});

test('todo: add, replace and done on open lines; bad index exits 2; tags add and rm on open and done items', () => {
  const bank = mkbank();
  const repo = mkrepo('todo-proj', 'main');
  const bin = mkBin();
  const run = (...args) => runB(bank, repo, bin, ['backlog', ...args]);
  assert.equal(run('add', 'Todo item', '--kind', 'feat', '--id', 'todo-item', '--intent', 'has todos').status, 0);
  const file = join(bank, 'work/todo-proj/backlog/todo-item.md');

  assert.equal(run('todo', 'todo-item', '--add', 'first', '--add', 'second').status, 0);
  assert.match(readFileSync(file, 'utf8'), /Todo:\n- \[ \] first\n- \[ \] second/);
  assert.equal(run('todo', 'todo-item', '--replace', '1', 'first again').status, 0);
  assert.equal(run('todo', 'todo-item', '--done', '2').status, 0);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^- \[ \] first again$/m);
  assert.match(text, /^- \[x\] second$/m);

  const badIndex = run('todo', 'todo-item', '--done', '5');
  assert.equal(badIndex.status, 2);
  assert.match(badIndex.stderr, /todo index 5 out of range \(1\.\.1\)/);
  const noFlags = run('todo', 'todo-item');
  assert.equal(noFlags.status, 2);
  assert.match(noFlags.stderr, /usage: bank backlog todo/);

  assert.equal(run('tag', 'add', 'todo-item', 'urgent').status, 0);
  assert.match(readFileSync(file, 'utf8'), /^tags: urgent$/m);
  const dup = run('tag', 'add', 'todo-item', 'urgent');
  assert.equal(dup.status, 0);
  assert.equal(dup.stdout.trim(), 'tag urgent already present');
  const rm = run('tag', 'rm', 'todo-item', 'urgent');
  assert.equal(rm.status, 0);
  assert.equal(rm.stdout.trim(), 'tag urgent removed');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /^tags:/m);
  const absent = run('tag', 'rm', 'todo-item', 'urgent');
  assert.equal(absent.status, 0);
  assert.equal(absent.stdout.trim(), 'tag urgent not present');

  const badSlug = run('tag', 'add', 'todo-item', 'Bad_Tag');
  assert.equal(badSlug.status, 2);
  assert.match(badSlug.stderr, /usage: bank backlog tag add\|rm/);
  const badAction = run('tag', 'toggle', 'todo-item', 'ok');
  assert.equal(badAction.status, 2);

  assert.equal(run('add', 'Keyed item', '--kind', 'chore', '--id', 'keyed-item', '--intent', 'key lookup').status, 0);
  const keyed = run('show', 'keyed-item');
  const key = keyed.stdout.match(/^key: (TP-\d+)$/m)?.[1] || '';
  assert.ok(key, keyed.stdout);
  assert.equal(run('done', 'keyed-item', '--evidence', 'closed').status, 0);
  const byKey = run('tag', 'add', key.toLowerCase(), 'archived');
  assert.equal(byKey.status, 0, byKey.stderr);
  const doneFile = join(bank, 'work/todo-proj/backlog/done', `keyed-item-${localToday()}.md`);
  assert.match(readFileSync(doneFile, 'utf8'), /^tags: archived$/m);
  assert.equal(run('tag', 'add', 'TP-99', 'x').status, 2);
});

test('todo: replacing a line keeps its indented attached body line, unknown frontmatter and body lines', () => {
  const bank = mkbank();
  const repo = mkrepo('todo-proj', 'main');
  const bin = mkBin();
  const run = (...args) => runB(bank, repo, bin, ['backlog', ...args]);
  const file = join(bank, 'work/todo-proj/backlog/attached-item.md');
  put(bank, 'work/todo-proj/backlog/attached-item.md', [
    '---',
    'kind: feat',
    'status: ready',
    'custom-key: keep me',
    '---',
    '# Attached item',
    'Intent: keeps attached lines',
    'Todo:',
    '- [ ] first step',
    '  attached body detail',
    '- [ ] second step',
    'Unknown body line',
  ].join('\n') + '\n');

  const replaced = run('todo', 'attached-item', '--replace', '1', 'first step rewritten');
  assert.equal(replaced.status, 0, replaced.stderr);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^custom-key: keep me$/m);
  assert.match(text, /^- \[ \] first step rewritten\n {2}attached body detail$/m);
  assert.match(text, /^- \[ \] second step$/m);
  assert.match(text, /^Unknown body line$/m);
});

test('show: key resolution and bounded output with configured limits', () => {
  const bank = mkbank();
  const repo = mkrepo('show-proj', 'main');
  const bin = mkBin();
  const comments = Array.from({ length: 4 }, (_, i) => `- 2026-12-01 10:0${i} lead: comment ${i} ${'x'.repeat(80)}`).join('\n');
  put(bank, 'work/show-proj/backlog/show-item.md', [
    '---',
    'key: SH-1',
    'created: 2026-12-01',
    'kind: feat',
    'status: ready',
    'custom: keep-me',
    '---',
    '# Show item',
    'Intent: show works',
    '## Notes',
    'n'.repeat(300),
    '## Comments',
    comments,
    '',
  ].join('\n'));

  const byKey = runB(bank, repo, bin, ['backlog', 'show', 'sh-1'], {
    BANK_BACKLOG_SHOW_COMMENTS_MAX_COUNT: '2',
    BANK_BACKLOG_SHOW_COMMENT_MAX_BYTES: '60',
    BANK_BACKLOG_SHOW_NOTES_MAX_BYTES: '120',
  });
  assert.equal(byKey.status, 0, byKey.stderr);
  assert.match(byKey.stdout, /^# SH-1 Show item$/m);
  assert.match(byKey.stdout, /^custom: keep-me$/m);
  assert.match(byKey.stdout, /^Intent: show works$/m);
  assert.match(byKey.stdout, /2 older comments/);
  assert.match(byKey.stdout, /\[truncated\]/);
  assert.ok(byKey.stdout.includes('comment 3'), 'latest comment present');
  assert.ok(!byKey.stdout.includes('comment 0'), 'older comment omitted');

  const badKey = runB(bank, repo, bin, ['backlog', 'show', 'SZ-9']);
  assert.equal(badKey.status, 2);
  assert.match(badKey.stderr, /unknown item SZ-9; run backlog list/);

  const unknownFlag = runB(bank, repo, bin, ['backlog', 'show', 'show-item', '--by']);
  assert.equal(unknownFlag.status, 0, 'unused flags are ignored on show');
});

test('list: statuses, parent and blocked sub-lines, drift, and cleanup block', () => {
  const bank = mkbank();
  const repo = mkrepo('list-proj', 'main');
  const bin = mkBin();
  const bd = join(bank, 'work/list-proj/backlog');

  put(bank, 'work/list-proj/backlog/run-idle.md', '---\nkind: feat\nstatus: running\nassignee: agent-1\n---\n# Run idle\nIntent: runs\nTodo:\n');
  put(bank, 'work/list-proj/backlog/run-idle.claim', linkText('run-idle', repo));

  put(bank, 'work/list-proj/backlog/blocked-item.md', '---\nkind: feat\nstatus: blocked\n---\n# Blocked item\nIntent: blocked\n## Comments\n- 2026-12-01 10:00 lead: waiting on review\n');
  put(bank, 'work/list-proj/backlog/parent-item.md', '---\nkind: feat\nstatus: ready\n---\n# Parent item\nIntent: parent\n');
  put(bank, 'work/list-proj/backlog/child-item.md', '---\nkind: feat\nstatus: ready\n---\n# Child item\nIntent: child\nParent: parent-item\n');
  put(bank, 'work/list-proj/backlog/all-done-parent.md', '---\nkind: feat\nstatus: ready\n---\n# All done parent\nIntent: parent\n');
  put(bank, 'work/list-proj/backlog/done/kid-2026-12-01.md', '---\nstatus: done\n---\n# Kid\nIntent: kid\nParent: all-done-parent\n');
  const today = localToday();
  put(bank, `work/list-proj/backlog/done/old-${today}.md`, '---\nstatus: done\n---\n# Old\nTodo:\n- [ ] leftover step\n- [ ] second leftover\n');

  const r = runB(bank, repo, bin, ['backlog', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^- run-idle \[feat\] \[running\] \[drift: worktree missing\] .*run-idle$/m);
  assert.match(r.stdout, /^- blocked-item \[feat\] \[blocked\]/m);
  assert.match(r.stdout, /^ {4}blocked: 2026-12-01 10:00 lead: waiting on review$/m);
  assert.match(r.stdout, /^ {4}parent: parent-item \(open\)$/m);
  assert.match(r.stdout, /^idle link: run-idle \[worktree missing\] run-idle \(backlog release run-idle\)$/m);
  assert.match(r.stdout, /^all-done-parent: all children done$/m);
  assert.match(r.stdout, new RegExp(`^done old \\(${today}\\) has open Todo: leftover step$`, 'm'));
  assert.match(r.stdout, /^Cleanup \(commands in the protocol\):$/m);

  assert.ok(existsSync(bd));
});

test('error exit codes: bad input, missing intent, blocked without comment, done status, unknown item, --measure, removed verbs, missing bank', () => {
  const bank = mkbank();
  const repo = mkrepo('err-proj', 'main');
  const bin = mkBin();
  const run = (...args) => runB(bank, repo, bin, ['backlog', ...args]);

  const badKind = run('add', 'Bad kind', '--kind', 'nope');
  assert.equal(badKind.status, 2);
  assert.match(badKind.stderr, /usage: bank backlog add/);

  const longTitle = run('add', 'one two three four five six', '--kind', 'feat');
  assert.equal(longTitle.status, 2);
  assert.match(longTitle.stderr, /title too long/);

  const dup = run('add', 'Dup item', '--kind', 'feat', '--id', 'dup-item', '--intent', 'x');
  assert.equal(dup.status, 0, dup.stderr);
  const dupAgain = run('add', 'Dup item', '--kind', 'feat', '--id', 'dup-item', '--intent', 'x');
  assert.equal(dupAgain.status, 2);
  assert.match(dupAgain.stderr, /dup-item exists; pick another --id/);

  const badParent = run('add', 'Orphan', '--kind', 'feat', '--id', 'orphan', '--parent', 'missing-parent', '--intent', 'x');
  assert.equal(badParent.status, 2);
  assert.match(badParent.stderr, /unknown --parent missing-parent/);

  const noIntentWait = run('add', 'Waiter', '--kind', 'feat', '--id', 'waiter', '--waits-on', 'dup-item');
  assert.equal(noIntentWait.status, 2);
  assert.match(noIntentWait.stderr, /--waits-on requires --intent/);

  assert.equal(run('add', 'Triage item', '--kind', 'feat', '--id', 'triage-item').status, 0);
  const leaveTriage = run('status', 'triage-item', 'ready');
  assert.equal(leaveTriage.status, 2);
  assert.match(leaveTriage.stderr, /cannot leave triage without an Intent/);
  const startNoIntent = run('start', 'triage-item', '--assignee', 'agent-1');
  assert.equal(startNoIntent.status, 2);
  assert.match(startNoIntent.stderr, /no Intent: line/);

  const blockedNoComment = run('status', 'dup-item', 'blocked');
  assert.equal(blockedNoComment.status, 2);
  assert.match(blockedNoComment.stderr, /blocked requires --comment/);
  const doneStatus = run('status', 'dup-item', 'done');
  assert.equal(doneStatus.status, 2);
  assert.match(doneStatus.stderr, /use backlog done/);

  const unknown = run('show', 'nope');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown item nope; run backlog list/);

  const measureAdd = run('add', 'Measured', '--kind', 'feat', '--id', 'measured', '--measure', 'm-1');
  assert.equal(measureAdd.status, 2);
  assert.match(measureAdd.stderr, /--measure is not supported/);
  const measureStatus = run('status', 'dup-item', '--measure', 'm-1');
  assert.equal(measureStatus.status, 2);
  assert.match(measureStatus.stderr, /--measure is not supported/);
  const measureList = run('list', '--measure', 'm-1');
  assert.equal(measureList.status, 2);
  assert.equal(existsSync(join(bank, 'work/err-proj/backlog/measured.md')), false);

  for (const verb of ['migrate-colors', 'backfill-keys', 'rename']) {
    const removed = run(verb);
    assert.equal(removed.status, 2, verb);
    assert.match(removed.stderr, /usage: bank backlog </);
  }

  const nobank = runB(join(tmp(), 'nobank'), repo, bin, ['backlog', 'list']);
  assert.equal(nobank.status, 2);
  assert.match(nobank.stderr, /^bank: no bank at /);
});
