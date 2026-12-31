import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, mkrepo, g, mkbank } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { today as localToday } from '../../infra/time.ts';
import { readActions } from '../../entity/action-ledger.ts';
import { linkText } from '../../entity/backlog.ts';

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

const TEST_HOME = tmp('backlog-home-');
const runB = (bank: string, cwd: string, bin: string, args: string[], extra: Record<string, string> = {}) =>
  runBank(args, { cwd, env: { ...process.env, HOME: TEST_HOME, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ...extra } });

function addOrigin(repo: string) {
  const remote = join(tmp(), 'remote.git');
  mkdirSync(remote);
  g(remote, 'init', '-q', '--bare', '-b', 'main');
  g(repo, 'remote', 'add', 'origin', remote);
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  return remote;
}

test('end to end: add, start, verbs, open PR sync, merged PR sync to done with ledger rows', async () => {
  const bank = mkbank();
  const repo = mkrepo('e2e-proj', 'main');
  addOrigin(repo);
  const bin = mkBin();
  const ghLog = join(tmp(), 'gh.log');
  const base = { GH_LOG: ghLog };
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args], base);

  const add = await run('add', 'Ship ledger', '--kind', 'feat', '--id', 'ticket-one', '--intent', 'ticket goes end to end');
  assert.equal(add.status, 0, add.stderr);
  assert.equal(add.stdout.trim(), 'ticket-one');
  const itemFile = join(bank, 'work', 'e2e-proj', 'backlog', 'ticket-one.md');
  assert.match(readFileSync(itemFile, 'utf8'), /^key: EP-1$/m);

  const start = await run('start', 'ticket-one', '--assignee', 'agent-1');
  assert.equal(start.status, 0, start.stderr);
  const wt = join(repo, '.worktrees', 'ticket-one');
  assert.equal(start.stdout.trim().split('\n').at(-1), wt);
  assert.ok(existsSync(wt));
  assert.equal(g(wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'ticket-one');
  assert.match(readFileSync(join(bank, 'work/e2e-proj/backlog/ticket-one.claim'), 'utf8'), /^ticket-one$/m);

  const assign = await run('assign', 'ticket-one', 'agent-2', '--reason', 'taking over');
  assert.equal(assign.status, 0, assign.stderr);
  assert.match(assign.stdout, /ticket-one: assignee agent-1 -> agent-2: taking over/);

  const status = await run('status', 'ticket-one', 'review');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /ticket-one: running -> review/);

  assert.equal((await run('todo', 'ticket-one', '--add', 'write test')).status, 0);
  const shownOpen = await run('show', 'ticket-one');
  assert.equal(shownOpen.status, 0, shownOpen.stderr);
  assert.match(shownOpen.stdout, /^1\. \[ \] write test$/m);
  assert.equal((await run('todo', 'ticket-one', '--replace', '1', 'write tests')).status, 0);
  assert.equal((await run('todo', 'ticket-one', '--done', '1')).status, 0);
  assert.match(readFileSync(itemFile, 'utf8'), /^- \[x\] write tests$/m);

  const comment = await run('comment', 'ticket-one', 'hello', '--by', 'lead');
  assert.equal(comment.status, 0, comment.stderr);
  assert.match(comment.stdout, /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} lead: hello$/m);

  assert.equal((await run('tag', 'add', 'ticket-one', 'urgent')).status, 0);
  const show = await run('show', 'ticket-one');
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /^# EP-1 Ship ledger$/m);
  assert.match(show.stdout, /^Intent: ticket goes end to end$/m);
  assert.match(show.stdout, /^tags: urgent$/m);
  assert.match(show.stdout, /lead: hello/);

  const list = await run('list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^- EP-1 Ship ledger \[feat\] \[review\] @agent-2 ticket-one$/m);

  const ghBase = {
    GH_REPO: JSON.stringify({ defaultBranchRef: { name: 'main' } }),
  };
  const open = await runB(bank, repo, bin, ['backlog', 'sync'], {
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
  const listedOpen = await run('list');
  assert.match(listedOpen.stdout, /PR 9/);

  const mergedAt = new Date(Date.now() + 60000).toISOString();
  const mergedDate = localToday(new Date(mergedAt));
  const merged = await runB(bank, repo, bin, ['backlog', 'sync'], {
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
  assert.ok(mergeRow);
  assert.equal(mergeRow.branch, 'ticket-one');
  assert.equal(mergeRow.detail, `PR 7 merged ${mergedDate}`);
});

test('claim: refused in main checkout, succeeds from a linked worktree, warns on branch name, refuses a taken link', async () => {
  const bank = mkbank();
  const repo = mkrepo('claim-proj', 'main');
  const bin = mkBin();
  const run = (cwd: string, ...args: string[]) => runB(bank, cwd, bin, ['backlog', ...args]);
  assert.equal((await run(repo, 'add', 'Claim one', '--kind', 'feat', '--id', 'claim-one', '--intent', 'claim works')).status, 0);
  assert.equal((await run(repo, 'add', 'Claim two', '--kind', 'feat', '--id', 'claim-two', '--intent', 'claim works')).status, 0);

  const refused = await run(repo, 'claim', 'claim-one');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /main checkout refused/);

  const wt = join(repo, '.worktrees', 'claim-one');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'claim-one');
  const claimed = await run(wt, 'claim', 'claim-one');
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(claimed.stdout.trim(), 'claimed claim-one by claim-one');
  const link = readFileSync(join(bank, 'work/claim-proj/backlog/claim-one.claim'), 'utf8');
  const lines = link.trimEnd().split('\n');
  assert.equal(lines[0], 'claim-one');
  assert.match(lines[1], /^checkout: /);
  assert.match(lines[2], /^linked: /);
  const again = await run(wt, 'claim', 'claim-one');
  assert.equal(again.status, 0);
  assert.equal(again.stdout.trim(), 'claimed claim-one by claim-one');

  const wtOther = join(repo, '.worktrees', 'other');
  g(repo, 'worktree', 'add', '-q', wtOther, '-b', 'other');
  const other = await run(wtOther, 'claim', 'claim-two');
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stderr, /warning: claim-two: branch 'other' is not 'claim-two'/);
  const wtThird = join(repo, '.worktrees', 'third');
  g(repo, 'worktree', 'add', '-q', wtThird, '-b', 'third');
  const taken = await run(wtThird, 'claim', 'claim-two');
  assert.equal(taken.status, 1);
  assert.equal(taken.stdout.trim(), 'claim-two taken by other');
});

test('release and drop: own branch succeeds, another branch refused unless --force, drop removes file and claim', async () => {
  const bank = mkbank();
  const repo = mkrepo('drop-proj', 'main');
  const bin = mkBin();
  const run = (cwd: string, ...args: string[]) => runB(bank, cwd, bin, ['backlog', ...args]);
  assert.equal((await run(repo, 'add', 'Drop one', '--kind', 'chore', '--id', 'drop-one', '--intent', 'releases')).status, 0);
  const wt = join(repo, '.worktrees', 'drop-one');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'drop-one');
  assert.equal((await run(wt, 'claim', 'drop-one')).status, 0);

  const takenRelease = await run(repo, 'release', 'drop-one');
  assert.equal(takenRelease.status, 1);
  assert.match(takenRelease.stdout, /drop-one taken by drop-one; --force only if that branch is gone/);
  const released = await run(wt, 'release', 'drop-one');
  assert.equal(released.status, 0, released.stderr);
  assert.equal(released.stdout.trim(), 'released drop-one (drop-one)');
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.claim')), false);

  assert.equal((await run(wt, 'claim', 'drop-one')).status, 0);
  const takenDrop = await run(repo, 'drop', 'drop-one');
  assert.equal(takenDrop.status, 1);
  assert.match(takenDrop.stdout, /drop-one taken by drop-one; --force only if that branch is gone/);
  const dropped = await run(wt, 'drop', 'drop-one');
  assert.equal(dropped.status, 0, dropped.stderr);
  assert.equal(dropped.stdout.trim(), 'dropped drop-one (drop-one)');
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.md')), false);
  assert.equal(existsSync(join(bank, 'work/drop-proj/backlog/drop-one.claim')), false);
  const unknown = await run(repo, 'drop', 'drop-one');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown item drop-one/);
  const row = readActions({ project: 'drop-proj', bank }).find(r => r.action === 'backlog:drop');
  assert.equal(row?.item, 'drop-one');
});

test('done by hand: evidence required, taken link and open children refused, child then parent close; fix warning', async () => {
  const bank = mkbank();
  const repo = mkrepo('done-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  assert.equal((await run('add', 'Parent item', '--kind', 'feat', '--id', 'parent-item', '--intent', 'parent goal')).status, 0);
  assert.equal((await run('add', 'Child item', '--kind', 'fix', '--id', 'child-item', '--parent', 'parent-item', '--intent', 'child goal')).status, 0);
  const parentTxt = readFileSync(join(bank, 'work/done-proj/backlog/parent-item.md'), 'utf8');
  assert.match(parentTxt, /^color: teal$/m);

  const noEvidence = await run('done', 'child-item', '--evidence');
  assert.equal(noEvidence.status, 2);
  assert.match(noEvidence.stderr, /--evidence needs a path/);

  assert.equal((await run('claim', 'child-item', '--branch', 'other', '--checkout', repo)).status, 0);
  const taken = await run('done', 'child-item', '--evidence', 'ok');
  assert.equal(taken.status, 1);
  assert.match(taken.stdout, /child-item taken by other; --force only if that branch is gone/);
  assert.equal((await run('release', 'child-item', '--force')).status, 0);

  const parentBlocked = await run('done', 'parent-item', '--evidence', 'ok');
  assert.equal(parentBlocked.status, 1);
  assert.match(parentBlocked.stdout, /parent-item has open children: child-item; close them first or --force/);

  const childDone = await run('done', 'child-item', '--evidence', 'ok');
  assert.equal(childDone.status, 0, childDone.stderr);
  assert.match(childDone.stderr, /warn: child-item is kind fix and closes without Cause: and catchable: yes\|no/);
  assert.match(childDone.stdout, /^done child-item -> done\/child-item-\d{4}-\d{2}-\d{2}\.md$/m);
  assert.match(childDone.stdout, /reminder: update the session log/);
  const doneFile = join(bank, 'work/done-proj/backlog/done', `child-item-${localToday()}.md`);
  assert.match(readFileSync(doneFile, 'utf8'), /^Done: ok$/m);

  assert.equal((await run('done', 'child-item', '--evidence', 'ok')).status, 2);
  const parentDone = await run('done', 'parent-item', '--evidence', 'ok');
  assert.equal(parentDone.status, 0, parentDone.stderr);
  assert.equal(existsSync(join(bank, 'work/done-proj/backlog/parent-item.md')), false);
  const rows = readActions({ project: 'done-proj', bank }).filter(r => r.action === 'backlog:done');
  assert.deepEqual(rows.map(r => r.item), ['child-item', 'parent-item']);
});

test('todo: add, replace and done on open lines; bad index exits 2; tags add and rm on open and done items', async () => {
  const bank = mkbank();
  const repo = mkrepo('todo-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  assert.equal((await run('add', 'Todo item', '--kind', 'feat', '--id', 'todo-item', '--intent', 'has todos')).status, 0);
  const file = join(bank, 'work/todo-proj/backlog/todo-item.md');

  assert.equal((await run('todo', 'todo-item', '--add', 'first', '--add', 'second')).status, 0);
  assert.match(readFileSync(file, 'utf8'), /Todo:\n- \[ \] first\n- \[ \] second/);
  assert.equal((await run('todo', 'todo-item', '--replace', '1', 'first again')).status, 0);
  assert.equal((await run('todo', 'todo-item', '--done', '2')).status, 0);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^- \[ \] first again$/m);
  assert.match(text, /^- \[x\] second$/m);

  const badIndex = await run('todo', 'todo-item', '--done', '5');
  assert.equal(badIndex.status, 2);
  assert.match(badIndex.stderr, /todo index 5 out of range \(1\.\.1\)/);
  const noFlags = await run('todo', 'todo-item');
  assert.equal(noFlags.status, 2);
  assert.match(noFlags.stderr, /usage: bank backlog todo/);

  assert.equal((await run('tag', 'add', 'todo-item', 'urgent')).status, 0);
  assert.match(readFileSync(file, 'utf8'), /^tags: urgent$/m);
  const dup = await run('tag', 'add', 'todo-item', 'urgent');
  assert.equal(dup.status, 0);
  assert.equal(dup.stdout.trim(), 'tag urgent already present');
  const rm = await run('tag', 'rm', 'todo-item', 'urgent');
  assert.equal(rm.status, 0);
  assert.equal(rm.stdout.trim(), 'tag urgent removed');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /^tags:/m);
  const absent = await run('tag', 'rm', 'todo-item', 'urgent');
  assert.equal(absent.status, 0);
  assert.equal(absent.stdout.trim(), 'tag urgent not present');

  const badSlug = await run('tag', 'add', 'todo-item', 'Bad_Tag');
  assert.equal(badSlug.status, 2);
  assert.match(badSlug.stderr, /usage: bank backlog tag add\|rm/);
  const badAction = await run('tag', 'toggle', 'todo-item', 'ok');
  assert.equal(badAction.status, 2);

  assert.equal((await run('add', 'Keyed item', '--kind', 'chore', '--id', 'keyed-item', '--intent', 'key lookup')).status, 0);
  const keyed = await run('show', 'keyed-item');
  const key = keyed.stdout.match(/^key: (TP-\d+)$/m)?.[1] || '';
  assert.ok(key, keyed.stdout);
  assert.equal((await run('done', 'keyed-item', '--evidence', 'closed')).status, 0);
  const byKey = await run('tag', 'add', key.toLowerCase(), 'archived');
  assert.equal(byKey.status, 0, byKey.stderr);
  const doneFile = join(bank, 'work/todo-proj/backlog/done', `keyed-item-${localToday()}.md`);
  assert.match(readFileSync(doneFile, 'utf8'), /^tags: archived$/m);
  assert.equal((await run('tag', 'add', 'TP-99', 'x')).status, 2);
});

test('todo: replacing a line keeps its indented attached body line, unknown frontmatter and body lines', async () => {
  const bank = mkbank();
  const repo = mkrepo('todo-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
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

  const replaced = await run('todo', 'attached-item', '--replace', '1', 'first step rewritten');
  assert.equal(replaced.status, 0, replaced.stderr);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^custom-key: keep me$/m);
  assert.match(text, /^- \[ \] first step rewritten\n {2}attached body detail$/m);
  assert.match(text, /^- \[ \] second step$/m);
  assert.match(text, /^Unknown body line$/m);
});

test('show: key resolution and bounded output with configured limits', async () => {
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

  const byKey = await runB(bank, repo, bin, ['backlog', 'show', 'sh-1'], {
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

  const badKey = await runB(bank, repo, bin, ['backlog', 'show', 'SZ-9']);
  assert.equal(badKey.status, 2);
  assert.match(badKey.stderr, /unknown item SZ-9; run backlog list/);

  const unknownFlag = await runB(bank, repo, bin, ['backlog', 'show', 'show-item', '--by']);
  assert.equal(unknownFlag.status, 2, 'unknown flags are refused on show');
  assert.match(unknownFlag.stderr, /unknown flag --by/);
});

test('list: statuses, parent and blocked sub-lines, drift, and cleanup block', async () => {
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

  const r = await runB(bank, repo, bin, ['backlog', 'list']);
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

test('error exit codes: bad input, missing intent, blocked without comment, done status, unknown item, --measure, removed verbs, missing bank', async () => {
  const bank = mkbank();
  const repo = mkrepo('err-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);

  const badKind = await run('add', 'Bad kind', '--kind', 'nope');
  assert.equal(badKind.status, 2);
  assert.match(badKind.stderr, /usage: bank backlog add/);

  const longTitle = await run('add', 'one two three four five six', '--kind', 'feat');
  assert.equal(longTitle.status, 2);
  assert.match(longTitle.stderr, /title too long/);

  const dup = await run('add', 'Dup item', '--kind', 'feat', '--id', 'dup-item', '--intent', 'x');
  assert.equal(dup.status, 0, dup.stderr);
  const dupAgain = await run('add', 'Dup item', '--kind', 'feat', '--id', 'dup-item', '--intent', 'x');
  assert.equal(dupAgain.status, 2);
  assert.match(dupAgain.stderr, /dup-item exists; pick another --id/);

  const badParent = await run('add', 'Orphan', '--kind', 'feat', '--id', 'orphan', '--parent', 'missing-parent', '--intent', 'x');
  assert.equal(badParent.status, 2);
  assert.match(badParent.stderr, /unknown --parent missing-parent/);

  const noIntentWait = await run('add', 'Waiter', '--kind', 'feat', '--id', 'waiter', '--waits-on', 'dup-item');
  assert.equal(noIntentWait.status, 2);
  assert.match(noIntentWait.stderr, /--waits-on requires --intent/);

  assert.equal((await run('add', 'Triage item', '--kind', 'feat', '--id', 'triage-item')).status, 0);
  const leaveTriage = await run('status', 'triage-item', 'ready');
  assert.equal(leaveTriage.status, 2);
  assert.match(leaveTriage.stderr, /cannot leave triage without an Intent/);
  const startNoIntent = await run('start', 'triage-item', '--assignee', 'agent-1');
  assert.equal(startNoIntent.status, 2);
  assert.match(startNoIntent.stderr, /no Intent: line/);

  const blockedNoComment = await run('status', 'dup-item', 'blocked');
  assert.equal(blockedNoComment.status, 2);
  assert.match(blockedNoComment.stderr, /blocked requires --comment/);
  const doneStatus = await run('status', 'dup-item', 'done');
  assert.equal(doneStatus.status, 2);
  assert.match(doneStatus.stderr, /use backlog done/);

  const unknown = await run('show', 'nope');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown item nope; run backlog list/);

  const measureAdd = await run('add', 'Measured', '--kind', 'feat', '--id', 'measured', '--measure', 'm-1');
  assert.equal(measureAdd.status, 2);
  assert.match(measureAdd.stderr, /--measure is not supported/);
  const measureStatus = await run('status', 'dup-item', '--measure', 'm-1');
  assert.equal(measureStatus.status, 2);
  assert.match(measureStatus.stderr, /--measure is not supported/);
  const measureList = await run('list', '--measure', 'm-1');
  assert.equal(measureList.status, 2);
  assert.equal(existsSync(join(bank, 'work/err-proj/backlog/measured.md')), false);

  for (const verb of ['migrate-colors', 'backfill-keys', 'rename']) {
    const removed = await run(verb);
    assert.equal(removed.status, 2, verb);
    assert.match(removed.stderr, /usage: bank backlog </);
  }

  const nobank = await runB(join(tmp(), 'nobank'), repo, bin, ['backlog', 'list']);
  assert.equal(nobank.status, 2);
  assert.match(nobank.stderr, /^bank: no bank at /);
});

test('add --parent: resolves a key or full id for open and done parents; unknown and missing values exit 2', async () => {
  const bank = mkbank();
  const repo = mkrepo('add-parent-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/add-parent-proj/backlog');

  assert.equal((await run('add', 'Open parent', '--kind', 'feat', '--id', 'open-parent', '--intent', 'parent goal')).status, 0);
  const openParentKey = (await run('show', 'open-parent')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.ok(openParentKey, 'open parent has a key');

  const byOpenKey = await run('add', 'Key child', '--kind', 'feat', '--id', 'key-child', '--parent', openParentKey.toLowerCase(), '--intent', 'child goal');
  assert.equal(byOpenKey.status, 0, byOpenKey.stderr);
  assert.match(readFileSync(join(bd, 'key-child.md'), 'utf8'), /^Parent: open-parent$/m);

  assert.equal((await run('add', 'Done parent', '--kind', 'feat', '--id', 'done-parent', '--intent', 'done goal')).status, 0);
  const doneParentKey = (await run('show', 'done-parent')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.ok(doneParentKey, 'done parent has a key');
  assert.equal((await run('done', 'done-parent', '--evidence', 'closed')).status, 0);

  const byDoneKey = await run('add', 'Key done child', '--kind', 'feat', '--id', 'key-done-child', '--parent', doneParentKey, '--intent', 'child goal');
  assert.equal(byDoneKey.status, 0, byDoneKey.stderr);
  assert.match(readFileSync(join(bd, 'key-done-child.md'), 'utf8'), /^Parent: done-parent$/m);

  const byDoneId = await run('add', 'Id done child', '--kind', 'feat', '--id', 'id-done-child', '--parent', 'done-parent', '--intent', 'child goal');
  assert.equal(byDoneId.status, 0, byDoneId.stderr);
  assert.match(readFileSync(join(bd, 'id-done-child.md'), 'utf8'), /^Parent: done-parent$/m);

  const unknown = await run('add', 'Unknown child', '--kind', 'feat', '--id', 'unknown-child', '--parent', 'nope-item', '--intent', 'child goal');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown --parent nope-item; run backlog list/);
  assert.equal(existsSync(join(bd, 'unknown-child.md')), false);

  const none = await run('add', 'None child', '--kind', 'feat', '--id', 'none-child', '--parent', 'none', '--intent', 'child goal');
  assert.equal(none.status, 2);
  assert.match(none.stderr, /unknown --parent none; run backlog list/);
  assert.equal(existsSync(join(bd, 'none-child.md')), false);

  const missing: Array<[string, string[]]> = [
    ['missing-parent', ['--parent']],
    ['blank-parent', ['--parent', '   ']],
    ['flag-parent', ['--parent', '--intent', 'child goal']],
  ];
  for (const [id, extra] of missing) {
    const r = await run('add', 'Missing parent', '--kind', 'feat', '--id', id, ...extra);
    assert.equal(r.status, 2, id);
    assert.match(r.stderr, /--parent/, id);
    assert.equal(existsSync(join(bd, `${id}.md`)), false, id);
  }
});

test('status --parent: sets, replaces and removes the parent without changing lane or other lines', async () => {
  const bank = mkbank();
  const repo = mkrepo('status-parent-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/status-parent-proj/backlog');
  const stripTouched = (text: string) => text.split('\n').filter(l => !l.startsWith('touched:')).join('\n');

  assert.equal((await run('add', 'Parent a', '--kind', 'feat', '--id', 'parent-a', '--intent', 'a goal')).status, 0);
  assert.equal((await run('add', 'Parent b', '--kind', 'feat', '--id', 'parent-b', '--intent', 'b goal')).status, 0);
  const keyA = (await run('show', 'parent-a')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  const keyB = (await run('show', 'parent-b')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.ok(keyA && keyB);

  assert.equal((await run('add', 'Triage child', '--kind', 'feat', '--id', 'triage-child')).status, 0);
  assert.equal((await run('comment', 'triage-child', 'note one', '--by', 'lead')).status, 0);
  assert.equal((await run('todo', 'triage-child', '--add', 'step one')).status, 0);
  const triageFile = join(bd, 'triage-child.md');
  const triageBefore = readFileSync(triageFile, 'utf8');

  const set = await run('status', 'triage-child', '--parent', keyA);
  assert.equal(set.status, 0, set.stderr);
  let text = readFileSync(triageFile, 'utf8');
  assert.match(text, /^Parent: parent-a$/m);
  assert.match(text, /^status: triage$/m);
  assert.doesNotMatch(text, /^Intent:/m);
  assert.equal(stripTouched(text).replace(/^Parent: parent-a\n/m, ''), stripTouched(triageBefore));
  assert.match(readFileSync(join(bd, 'parent-a.md'), 'utf8'), /^color: \w+$/m);

  const replace = await run('status', 'triage-child', '--parent', keyB.toLowerCase());
  assert.equal(replace.status, 0, replace.stderr);
  text = readFileSync(triageFile, 'utf8');
  assert.match(text, /^Parent: parent-b$/m);
  assert.doesNotMatch(text, /^Parent: parent-a$/m);
  assert.match(text, /^status: triage$/m);
  assert.equal(stripTouched(text).replace(/^Parent: parent-b\n/m, ''), stripTouched(triageBefore));
  assert.match(readFileSync(join(bd, 'parent-b.md'), 'utf8'), /^color: \w+$/m);

  const remove = await run('status', 'triage-child', '--parent', 'none');
  assert.equal(remove.status, 0, remove.stderr);
  text = readFileSync(triageFile, 'utf8');
  assert.doesNotMatch(text, /^Parent:/m);
  assert.match(text, /^status: triage$/m);
  assert.equal(stripTouched(text), stripTouched(triageBefore));

  assert.equal((await run('add', 'Ready child', '--kind', 'feat', '--id', 'ready-child', '--intent', 'ready goal')).status, 0);
  assert.equal((await run('comment', 'ready-child', 'note two', '--by', 'lead')).status, 0);
  const readyFile = join(bd, 'ready-child.md');
  const readyBefore = readFileSync(readyFile, 'utf8');
  const readySet = await run('status', 'ready-child', '--parent', keyA);
  assert.equal(readySet.status, 0, readySet.stderr);
  const readyText = readFileSync(readyFile, 'utf8');
  assert.match(readyText, /^Parent: parent-a$/m);
  assert.match(readyText, /^status: ready$/m);
  assert.match(readyText, /^Intent: ready goal$/m);
  assert.equal(stripTouched(readyText).replace(/^Parent: parent-a\n/m, ''), stripTouched(readyBefore));
});

test('status --parent: refuses self, descendant and unknown parents with the ticket unchanged', async () => {
  const bank = mkbank();
  const repo = mkrepo('cycle-parent-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/cycle-parent-proj/backlog');

  assert.equal((await run('add', 'Top item', '--kind', 'feat', '--id', 'top-item', '--intent', 'top goal')).status, 0);
  assert.equal((await run('add', 'Kid item', '--kind', 'feat', '--id', 'kid-item', '--parent', 'top-item', '--intent', 'kid goal')).status, 0);
  assert.equal((await run('add', 'Grandkid item', '--kind', 'feat', '--id', 'grandkid-item', '--parent', 'kid-item', '--intent', 'grandkid goal')).status, 0);
  assert.equal((await run('add', 'Done kid', '--kind', 'feat', '--id', 'done-kid', '--parent', 'top-item', '--intent', 'done kid goal')).status, 0);
  assert.equal((await run('done', 'done-kid', '--evidence', 'closed')).status, 0);

  const topFile = join(bd, 'top-item.md');
  const before = readFileSync(topFile, 'utf8');
  const cases: Array<[string[], RegExp]> = [
    [['top-item'], /parent cannot be the item itself/],
    [['kid-item'], /is a descendant of top-item/],
    [['grandkid-item'], /is a descendant of top-item/],
    [['done-kid'], /is a descendant of top-item/],
    [['ZZ-99'], /unknown --parent ZZ-99; run backlog list/],
    [['   '], /--parent/],
  ];
  for (const [args, re] of cases) {
    const r = await run('status', 'top-item', '--parent', ...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, re, args.join(' '));
    assert.equal(readFileSync(topFile, 'utf8'), before, args.join(' '));
  }
  const missing = await run('status', 'top-item', '--parent');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--parent/);
  assert.equal(readFileSync(topFile, 'utf8'), before);
});

test('status --parent: children rules hold after a later parent change, and a color conflict exits 2', async () => {
  const bank = mkbank();
  const repo = mkrepo('children-parent-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/children-parent-proj/backlog');

  assert.equal((await run('add', 'Group parent', '--kind', 'feat', '--id', 'group-parent', '--intent', 'group goal')).status, 0);
  assert.equal((await run('add', 'Group child', '--kind', 'feat', '--id', 'group-child', '--intent', 'child goal')).status, 0);
  const parentKey = (await run('show', 'group-parent')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.ok(parentKey);

  const set = await run('status', 'group-child', '--parent', parentKey);
  assert.equal(set.status, 0, set.stderr);
  assert.match(readFileSync(join(bd, 'group-parent.md'), 'utf8'), /^color: teal$/m);
  assert.match(readFileSync(join(bd, 'group-child.md'), 'utf8'), /^Parent: group-parent$/m);

  const listed = await run('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^ {4}parent: group-parent \(open\)$/m);

  const refusedDone = await run('done', 'group-parent', '--evidence', 'ok');
  assert.equal(refusedDone.status, 1);
  assert.match(refusedDone.stdout, /group-parent has open children: group-child; close them first or --force/);

  put(bank, 'work/children-parent-proj/backlog/other-parent.md', '---\ncolor: teal\nkind: feat\nstatus: ready\n---\n# Other parent\nIntent: other\n');
  const conflict = await run('status', 'group-child', '--parent', 'other-parent');
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /parent color conflict/);
  assert.match(readFileSync(join(bd, 'group-child.md'), 'utf8'), /^Parent: group-parent$/m);
});

test('strict flag validation: unknown flags and --flag=value exit 2 without mutating state', async () => {
  const bank = mkbank();
  const repo = mkrepo('flag-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/flag-proj/backlog');

  assert.equal((await run('add', 'Keep me', '--kind', 'feat', '--id', 'keep-me', '--intent', 'stays')).status, 0);
  const dryDrop = await run('drop', 'keep-me', '--dry-run');
  assert.equal(dryDrop.status, 2);
  assert.match(dryDrop.stderr, /unknown flag --dry-run/);
  assert.ok(existsSync(join(bd, 'keep-me.md')));

  const typoAdd = await run('add', 'Typo item', '--kind', 'feat', '--id', 'typo-item', '--intnt', 'oops');
  assert.equal(typoAdd.status, 2);
  assert.match(typoAdd.stderr, /unknown flag --intnt/);
  assert.equal(existsSync(join(bd, 'typo-item.md')), false);

  const eqFlag = await run('add', 'Eq item', '--kind=feat', '--id', 'eq-item', '--intent', 'nope');
  assert.equal(eqFlag.status, 2);
  assert.match(eqFlag.stderr, /unknown flag --kind=feat/);
  assert.equal(existsSync(join(bd, 'eq-item.md')), false);

  const syncUnknown = await run('sync', '--bogus');
  assert.equal(syncUnknown.status, 2);
  assert.match(syncUnknown.stderr, /unknown flag --bogus/);
});

test('waits-on resolves keys on add, status, and blocks start on stored key', async () => {
  const bank = mkbank();
  const repo = mkrepo('wait-key-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/wait-key-proj/backlog');

  assert.equal((await run('add', 'Blocker', '--kind', 'feat', '--id', 'blocker-item', '--intent', 'first')).status, 0);
  const blockerKey = (await run('show', 'blocker-item')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.ok(blockerKey);

  const added = await run('add', 'Waiter', '--kind', 'feat', '--id', 'waiter-item', '--intent', 'second', '--waits-on', blockerKey);
  assert.equal(added.status, 0, added.stderr);
  assert.match(readFileSync(join(bd, 'waiter-item.md'), 'utf8'), /^waits-on: blocker-item$/m);

  const unknownAdd = await run('add', 'Bad waiter', '--kind', 'feat', '--id', 'bad-waiter', '--intent', 'x', '--waits-on', 'WKP-99');
  assert.equal(unknownAdd.status, 2);
  assert.match(unknownAdd.stderr, /unknown --waits-on 'WKP-99'/);
  assert.equal(existsSync(join(bd, 'bad-waiter.md')), false);

  assert.equal((await run('add', 'Status waiter', '--kind', 'feat', '--id', 'status-waiter', '--intent', 'third')).status, 0);
  const statusSet = await run('status', 'status-waiter', 'todo', '--waits-on', blockerKey.toLowerCase());
  assert.equal(statusSet.status, 0, statusSet.stderr);
  assert.match(readFileSync(join(bd, 'status-waiter.md'), 'utf8'), /^waits-on: blocker-item$/m);

  const statusUnknown = await run('status', 'status-waiter', 'todo', '--waits-on', 'WKP-99');
  assert.equal(statusUnknown.status, 2);
  assert.match(statusUnknown.stderr, /unknown --waits-on 'WKP-99'/);

  put(bank, 'work/wait-key-proj/backlog/stored-key-waiter.md', `---\nkey: WKP-9\nkind: feat\nstatus: todo\nwaits-on: ${blockerKey}\n---\n# Stored key\nIntent: waits on stored key\nTodo:\n`);
  const started = await run('start', 'stored-key-waiter', '--assignee', 'agent-1');
  assert.equal(started.status, 2);
  assert.match(started.stderr, new RegExp(`waits-on open item '${blockerKey}'`));
});

test('keys are never reused after drop, and drop refuses open children unless --force', async () => {
  const bank = mkbank();
  const repo = mkrepo('key-reuse-proj', 'main');
  const bin = mkBin();
  const run = (...args: string[]) => runB(bank, repo, bin, ['backlog', ...args]);
  const bd = join(bank, 'work/key-reuse-proj/backlog');

  assert.equal((await run('add', 'First', '--kind', 'feat', '--id', 'first-item', '--intent', 'one')).status, 0);
  const firstKey = (await run('show', 'first-item')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.match(firstKey, /-1$/);
  const addRow = readActions({ project: 'key-reuse-proj', bank }).find(r => r.action === 'backlog:add');
  assert.equal(addRow?.meta?.key, firstKey);

  assert.equal((await run('drop', 'first-item')).status, 0);
  assert.equal((await run('add', 'Second', '--kind', 'feat', '--id', 'second-item', '--intent', 'two')).status, 0);
  const secondKey = (await run('show', 'second-item')).stdout.match(/^key: (\S+)$/m)?.[1] || '';
  assert.match(secondKey, /-2$/);

  assert.equal((await run('add', 'Child', '--kind', 'feat', '--id', 'child-item', '--parent', 'second-item', '--intent', 'kid')).status, 0);
  const refused = await run('drop', 'second-item');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /second-item has open children: child-item; close them first or --force/);
  assert.ok(existsSync(join(bd, 'second-item.md')));

  const forced = await run('drop', 'second-item', '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(existsSync(join(bd, 'second-item.md')), false);
});
