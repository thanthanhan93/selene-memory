import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, mkput, mkrepo, mkbank, run } from '../../testkit.ts';

const put = mkput(0);

function mkPushedRepo(name: string) {
  const remote = join(tmp('handoff-remote-'), `${name}.git`);
  mkdirSync(remote, { recursive: true });
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  const repo = mkrepo(name, 'main');
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'ignore' });
  return { repo, remote };
}

function addTicket(bank: string, repo: string, id = 'item-one') {
  const r = run(bank, repo, 'backlog', 'add', 'Test item', '--kind', 'feat', '--id', id, '--intent', 'verify handoff');
  assert.equal(r.status, 0, r.stderr);
  return id;
}

const VALID_HANDOFF = (extra = '') => [
  'Done:',
  '- did a thing',
  'Open:',
  '- none',
  'Handoff:',
  '- **Settled**',
  '  - decided X',
  '- **Pending**',
  '  - waiting on Y',
  '- **Next**',
  '  - run tests',
  extra,
].filter(Boolean).join('\n') + '\n';

test('handoff: refuses missing log without commenting on ticket', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-miss');
  addTicket(bank, repo);
  const r = run(bank, repo, 'handoff', 'item-one', 'work/h-miss/log/missing.md');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /log file not found/);
  assert.equal(r.stdout, '');
  const show = run(bank, repo, 'backlog', 'show', 'item-one');
  assert.doesNotMatch(show.stdout, /HANDOFF:/);
});

test('handoff: refuses missing Handoff: section and missing required groups', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-groups');
  addTicket(bank, repo);
  const noSection = 'Done:\n- x\nOpen:\n- none\n';
  put(bank, 'work/h-groups/log/no-section.md', noSection);
  const r1 = run(bank, repo, 'handoff', 'item-one', 'work/h-groups/log/no-section.md');
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /missing Handoff: section/);
  assert.equal(readFileSync(join(bank, 'work/h-groups/log/no-section.md'), 'utf8'), noSection);

  const missingGroups = 'Done:\n- x\nOpen:\n- none\nHandoff:\n- **Settled**\n  - a\n';
  put(bank, 'work/h-groups/log/missing-groups.md', missingGroups);
  const r2 = run(bank, repo, 'handoff', 'item-one', 'work/h-groups/log/missing-groups.md');
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /Pending/);
  assert.match(r2.stderr, /Next/);
  assert.equal(readFileSync(join(bank, 'work/h-groups/log/missing-groups.md'), 'utf8'), missingGroups);
  assert.doesNotMatch(run(bank, repo, 'backlog', 'show', 'item-one').stdout, /HANDOFF:/);
});

test('handoff: refuses broken local links (markdown and file://) while ignoring https and anchors', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-links');
  addTicket(bank, repo);
  put(bank, 'work/h-links/log/real.md', 'ok\n');
  const content = VALID_HANDOFF([
    '- [ok](real.md)',
    '- [web](https://example.com/page)',
    '- [anchor](#section)',
    '- [placeholder](<path>)',
    '- [bad](nope.md#L10-L20)',
    '- file:///definitely/missing/file.md',
  ].join('\n'));
  put(bank, 'work/h-links/log/bad-links.md', content);
  const r = run(bank, repo, 'handoff', 'item-one', 'work/h-links/log/bad-links.md');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /nope\.md/);
  assert.match(r.stderr, /file:\/\/\/definitely\/missing\/file\.md/);
  assert.doesNotMatch(r.stderr, /real\.md|example\.com|#section|<path>/);
  assert.equal(readFileSync(join(bank, 'work/h-links/log/bad-links.md'), 'utf8'), content);
  assert.doesNotMatch(run(bank, repo, 'backlog', 'show', 'item-one').stdout, /HANDOFF:/);
});

test('handoff: succeeds on clean pushed repo, records code state, posts HANDOFF, no warnings', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-clean');
  addTicket(bank, repo);
  const logRel = 'work/h-clean/log/2026-01-01-1200-test.md';
  put(bank, logRel, VALID_HANDOFF());
  const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const r = run(bank, repo, 'handoff', 'item-one', logRel, '--by', 'lead');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), `HANDOFF: ${logRel}`);

  const updated = readFileSync(join(bank, logRel), 'utf8');
  assert.match(updated, /- \*\*Code state\*\*/);
  assert.match(updated, / {2}- branch: main/);
  assert.match(updated, new RegExp(` {2}- commit: ${sha}`));
  assert.match(updated, / {2}- uncommitted: none/);
  assert.match(updated, / {2}- unpushed: no/);

  const show = run(bank, repo, 'backlog', 'show', 'item-one');
  assert.match(show.stdout, new RegExp(`lead: HANDOFF: ${logRel}`));
});

test('handoff: warns but succeeds on uncommitted changes and updates Code state idempotently', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-dirty');
  addTicket(bank, repo);
  const logRel = 'work/h-dirty/log/2026-01-01-1200-dirty.md';
  put(bank, logRel, VALID_HANDOFF());
  writeFileSync(join(repo, 'dirty.txt'), 'uncommitted\n');

  const r1 = run(bank, repo, 'handoff', 'item-one', logRel);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /warn: handoff has uncommitted changes: dirty\.txt/);
  const updated1 = readFileSync(join(bank, logRel), 'utf8');
  assert.match(updated1, / {2}- uncommitted: dirty\.txt/);
  assert.equal(updated1.match(/- \*\*Code state\*\*/g)?.length, 1);

  const r2 = run(bank, repo, 'handoff', 'item-one', logRel);
  assert.equal(r2.status, 0, r2.stderr);
  const updated2 = readFileSync(join(bank, logRel), 'utf8');
  assert.equal(updated2.match(/- \*\*Code state\*\*/g)?.length, 1);
});

test('handoff: warns on unpushed commits (ahead of upstream and no upstream with remote)', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-unpushed');
  addTicket(bank, repo);
  const logRel = 'work/h-unpushed/log/2026-01-01-1200-ahead.md';
  put(bank, logRel, VALID_HANDOFF());

  writeFileSync(join(repo, 'a.txt'), 'commit1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'ahead1'], { cwd: repo, stdio: 'ignore' });
  const r1 = run(bank, repo, 'handoff', 'item-one', logRel);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /warn: handoff has unpushed commits: 1 commit ahead of origin\/main/);
  assert.match(readFileSync(join(bank, logRel), 'utf8'), / {2}- unpushed: 1 commit ahead of origin\/main/);

  execFileSync('git', ['checkout', '-q', '-b', 'topic'], { cwd: repo, stdio: 'ignore' });
  const r2 = run(bank, repo, 'handoff', 'item-one', logRel);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /warn: handoff has unpushed commits: no upstream/);
  assert.match(readFileSync(join(bank, logRel), 'utf8'), / {2}- unpushed: no upstream/);
});

test('handoff: accepts --project override and keeps bank check clean of heading warnings', () => {
  const bank = mkbank(), repo = mkrepo('caller-proj');
  const other = mkrepo('other-proj');
  addTicket(bank, other, 'other-item');
  const logRel = 'work/other-proj/log/2026-01-01-1200-other.md';
  put(bank, logRel, VALID_HANDOFF());
  const r = run(bank, repo, 'handoff', 'other-item', logRel, '--project', 'other-proj');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `HANDOFF: ${logRel}`);
  assert.match(run(bank, other, 'backlog', 'show', 'other-item').stdout, new RegExp(`HANDOFF: ${logRel}`));
  const chk = run(bank, other, 'check');
  assert.doesNotMatch(chk.stdout + chk.stderr, /\[Log format\]|headings: need Done:/);
});

test('handoff: resolves repo-relative links inside a linked git worktree', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-worktree');
  addTicket(bank, repo);
  const wt = join(tmp('handoff-wt-'), 'linked');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(wt, 'wt-only.md'), 'worktree doc\n');
  const logRel = 'work/h-worktree/log/2026-01-01-1200-wt.md';
  put(bank, logRel, VALID_HANDOFF('- [wt doc](wt-only.md)'));

  const r = run(bank, wt, 'handoff', 'item-one', logRel);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `HANDOFF: ${logRel}`);
  assert.match(run(bank, wt, 'backlog', 'show', 'item-one').stdout, new RegExp(`HANDOFF: ${logRel}`));
});

test('handoff: strips git status letters from all lines of uncommitted changes', () => {
  const bank = mkbank(), { repo } = mkPushedRepo('h-multi-dirty');
  addTicket(bank, repo);
  writeFileSync(join(repo, 'first.txt'), 'v1\n');
  writeFileSync(join(repo, 'second.txt'), 'v1\n');
  execFileSync('git', ['add', 'first.txt', 'second.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'add two'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'first.txt'), 'v2\n');
  writeFileSync(join(repo, 'second.txt'), 'v2\n');
  const logRel = 'work/h-multi-dirty/log/2026-01-01-1200-multi.md';
  put(bank, logRel, VALID_HANDOFF());

  const r = run(bank, repo, 'handoff', 'item-one', logRel);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warn: handoff has uncommitted changes: first\.txt, second\.txt/);
  assert.match(readFileSync(join(bank, logRel), 'utf8'), / {2}- uncommitted: first\.txt, second\.txt/);
});
