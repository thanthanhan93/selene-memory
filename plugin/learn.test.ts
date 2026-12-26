import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../bin/testkit.ts';
import { bank, fakeOrca, put, putTicket, resetBank } from './testkit.ts';
import { statusBarSummary } from './lib/status-bar.ts';
import { today } from '../bin/infra/time.ts';
import type { LearnDaySummary, LearnFileSummary, LearnLine, LearnSearchHit } from './protocol.ts';

const {
  explainProposals,
  recordProposalsWithRefs,
} = await import('../bin/entity/learn-proposals.ts');
const { applyDecisionsBatch } = await import('../bin/entity/learn-decisions.ts');
const { fileGitHistory, gitHead, listUnapprovedFiles, resetLearnGitCache } = await import('./lib/learn-git.ts');
const { default: activate, deactivate } = await import('./worker.ts');

const start = (opts?: any) => { const f = fakeOrca(opts); activate(f.orca); return f; };

function gitExec(dir: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGit(dir: string) {
  gitExec(dir, 'init', '-q');
  gitExec(dir, 'config', 'user.email', 'test@example.com');
  gitExec(dir, 'config', 'user.name', 'Test User');
}

function commitAll(dir: string, msg: string) {
  gitExec(dir, 'add', '-A');
  gitExec(dir, 'commit', '-q', '-m', msg);
}

afterEach(() => {
  deactivate();
  resetLearnGitCache();
  resetBank();
  rmSync(join(bank, '.git'), { recursive: true, force: true });
  rmSync(join(bank, 'me.md'), { force: true });
});

test('learnDays handles neverRun, counts, states, rev caching, and group filter', async () => {
  const f = start();
  const empty = await f.handlers.learnDays({});
  assert.equal(empty.unchanged, false);
  assert.equal(empty.neverRun, true);
  assert.equal(empty.totalWaiting, 0);
  assert.deepEqual(empty.days, []);
  assert.deepEqual(empty.files, []);
  assert.equal(typeof empty.pollMs, 'number');

  const cached = await f.handlers.learnDays({ rev: empty.rev });
  assert.equal(cached.unchanged, true);
  assert.equal(cached.rev, empty.rev);

  recordProposalsWithRefs('2026-04-01', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Alpha rule 1' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Alpha rule 2' },
  ], { bank });
  recordProposalsWithRefs('2026-04-02', [
    { op: 'add', group: 'beta', target: 'groups/beta/guide.md', text: '- Beta rule 1' },
    { op: 'add', group: 'me', target: 'me.md', text: '- Me rule 1' },
  ], { bank });
  applyDecisionsBatch('2026-04-01', { numbers: [1], status: 'rejected' }, { bank });

  const view = await f.handlers.learnDays({ rev: empty.rev });
  assert.equal(view.unchanged, false);
  assert.equal(view.neverRun, false);
  assert.equal(view.totalWaiting, 3);
  assert.deepEqual(view.days.map((d: LearnDaySummary) => [d.day, d.count, d.waiting, d.state]), [
    ['2026-04-02', 2, 2, 'waiting'],
    ['2026-04-01', 2, 1, 'partly'],
  ]);
  assert.equal(view.files.at(-1).target, 'me.md');
  assert.deepEqual(view.files.map((x: LearnFileSummary) => x.target), [
    'groups/alpha/guide.md',
    'groups/beta/guide.md',
    'me.md',
  ]);

  const filtered = await f.handlers.learnDays({ group: 'alpha' });
  assert.deepEqual(filtered.files.map((x: LearnFileSummary) => x.target), ['groups/alpha/guide.md']);
});

test('learnDay reports empty, waiting, partly, done, failed states, recommendedCount, and unapproved changes', async () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');

  const f = start();
  const empty = await f.handlers.learnDay({ day: '2026-04-09' });
  assert.equal(empty.state, 'empty');
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.lines, []);
  assert.deepEqual(empty.unapproved, []);

  await assert.rejects(() => f.handlers.learnDay({ day: 'bad-day' }), { code: 'invalid_params' });

  recordProposalsWithRefs('2026-04-10', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Rule one' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Rule two' },
  ], { bank });
  explainProposals('2026-04-10', [
    { number: 1, title: 'T1', situation: 'S1', rule: 'R1', reason: 'Why1', recommendation: 'accept' },
  ], { bank });

  const waiting = await f.handlers.learnDay({ day: '2026-04-10' });
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.count, 2);
  assert.equal(waiting.waiting, 2);
  assert.equal(waiting.failed, 0);
  assert.equal(waiting.recommendedCount, 1);

  applyDecisionsBatch('2026-04-10', { numbers: [1], status: 'rejected' }, { bank });
  const partly = await f.handlers.learnDay({ day: '2026-04-10' });
  assert.equal(partly.state, 'partly');
  assert.equal(partly.recommendedCount, 0);

  applyDecisionsBatch('2026-04-10', { numbers: [2], status: 'failed', reason: 'boom' }, { bank });
  const failed = await f.handlers.learnDay({ day: '2026-04-10' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failed, 1);

  applyDecisionsBatch('2026-04-10', { numbers: [2], status: 'rejected' }, { bank });
  const done = await f.handlers.learnDay({ day: '2026-04-10' });
  assert.equal(done.state, 'done');
  assert.equal(done.waiting, 0);

  const commitDay = today();
  recordProposalsWithRefs(commitDay, [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Approved unrelated' },
  ], { bank });
  put('groups/alpha/guide.md', '# Alpha\n- Direct unapproved edit\n');
  commitAll(bank, 'manual edit');
  resetLearnGitCache();

  const withUnapproved = await f.handlers.learnDay({ day: commitDay });
  assert.ok(withUnapproved.unapproved.length >= 1);
  assert.equal(withUnapproved.unapproved[0].target, 'groups/alpha/guide.md');
  assert.deepEqual(withUnapproved.unapproved[0].lines, [{ sign: '+', text: '- Direct unapproved edit' }]);
});

test('learnFile paginates proposals and returns git history with unapproved flags', async () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- Initial\n');
  commitAll(bank, 'init');

  for (let i = 1; i <= 5; i++) {
    recordProposalsWithRefs(`2026-04-0${i}`, [
      { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: `- Rule ${i}` },
    ], { bank });
  }
  applyDecisionsBatch('2026-04-01', { numbers: [1], status: 'accepted' }, { bank });
  put('groups/alpha/guide.md', '# Alpha\n- Initial\n- Rule 1\n');
  commitAll(bank, 'approved change');

  put('groups/alpha/guide.md', '# Alpha\n- Initial\n- Rule 1\n- Sneaky unapproved\n');
  commitAll(bank, 'unapproved change');

  const f = start();
  const page1 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 2 });
  assert.equal(page1.total, 5);
  assert.equal(page1.offset, 0);
  assert.equal(page1.limit, 2);
  assert.equal(page1.lines.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.history.length, 3);
  assert.equal(page1.history[0].subject, 'unapproved change');
  assert.equal(page1.history[0].unapproved, true);
  assert.equal(page1.history[1].subject, 'approved change');
  assert.equal(page1.history[1].unapproved, false);

  const page2 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 4, limit: 2 });
  assert.equal(page2.lines.length, 1);
  assert.equal(page2.hasMore, false);

  await assert.rejects(() => f.handlers.learnFile({ target: '../secret.md' }), { code: 'invalid_params' });
});

test('me.md privacy: unrelated sentinel lines never leak through learn endpoints or git history', async () => {
  const sentinel = 'SUPER_SECRET_ME_SENTINEL_987654';
  const diskSentinel = 'UNCOMMITTED_DISK_ME_SENTINEL_123456';
  initGit(bank);
  put('me.md', `# Me\n- ${sentinel}\n- Old rule\n`);
  commitAll(bank, 'init me');

  recordProposalsWithRefs('2026-04-11', [
    { op: 'add', group: 'me', target: 'me.md', text: '- Public proposed rule' },
  ], { bank });
  applyDecisionsBatch('2026-04-11', { numbers: [1], status: 'accepted' }, { bank });
  put('me.md', `# Me\n- ${sentinel}\n- Old rule\n- Public proposed rule\n`);
  commitAll(bank, 'apply public rule');
  put('me.md', `# Me\n- ${sentinel}\n- Old rule\n- Public proposed rule\n- ${diskSentinel}\n`);

  const f = start();
  const days = await f.handlers.learnDays({});
  const day = await f.handlers.learnDay({ day: '2026-04-11' });
  const file = await f.handlers.learnFile({ target: 'me.md' });
  const search = await f.handlers.learnSearch({ q: 'sentinel' });
  const searchAll = await f.handlers.learnSearch({ q: 'rule' });

  for (const payload of [days, day, file, search, searchAll]) {
    assert.equal(JSON.stringify(payload).includes(diskSentinel), false, 'uncommitted me.md sentinel leaked');
  }
  for (const payload of [days, day, file.lines, file.history[0], search, searchAll]) {
    assert.equal(JSON.stringify(payload).includes(sentinel), false, 'unrelated me.md sentinel leaked');
  }
  assert.equal(file.history[0].subject, 'apply public rule');
  assert.deepEqual(file.history[0].lines, [{ sign: '+', text: '- Public proposed rule' }]);
  assert.equal(file.history[0].unapproved, false);
});

test('learnSearch finds matching proposals, respects group filter, and caps at 60', async () => {
  const items = [];
  for (let i = 1; i <= 70; i++) {
    items.push({
      op: 'add',
      group: i <= 65 ? 'alpha' : 'beta',
      target: i <= 65 ? 'groups/alpha/guide.md' : 'groups/beta/guide.md',
      text: `- Common needle rule ${i}`,
    });
  }
  recordProposalsWithRefs('2026-04-12', items, { bank });

  const f = start();
  assert.deepEqual(await f.handlers.learnSearch({ q: '' }), { total: 0, results: [] });

  const all = await f.handlers.learnSearch({ q: 'needle' });
  assert.equal(all.total, 70);
  assert.equal(all.results.length, 60);

  const beta = await f.handlers.learnSearch({ q: 'needle', group: 'beta' });
  assert.equal(beta.total, 5);
  assert.equal(beta.results.length, 5);
  assert.ok(beta.results.every((r: LearnSearchHit) => r.group === 'beta'));
});

test('learnDecide enforces strict input guard and reverts failed writes to waiting with reason', async () => {
  put('groups/alpha/guide.md', '# Alpha\n- Original line\n');
  recordProposalsWithRefs('2026-04-13', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- New line' },
    { op: 'edit', group: 'alpha', target: 'groups/alpha/guide.md', before: '- Missing line', text: '- Edited' },
  ], { bank });

  const f = start();
  for (const bad of [
    null,
    { day: 'bad', number: 1, status: 'accepted' },
    { day: '2026-04-13', number: 0, status: 'accepted' },
    { day: '2026-04-13', number: 1, status: 'waiting' },
    { day: '2026-04-13', number: 1, status: 'failed' },
    { day: '2026-04-13', number: 1, status: 'accepted', text: 'inject' },
    { day: '2026-04-13', number: 1, status: 'accepted', before: 'inject' },
    { day: '2026-04-13', number: 1, status: 'accepted', path: 'me.md' },
    { day: '2026-04-13', number: 1, status: 'accepted', target: 'me.md' },
    { day: '2026-04-13', number: 1, status: 'accepted', content: 'inject' },
  ]) {
    await assert.rejects(() => f.handlers.learnDecide(bad), { code: 'invalid_params' });
  }

  const okRes = await f.handlers.learnDecide({ day: '2026-04-13', number: 1, status: 'accepted' });
  assert.deepEqual(okRes, { ok: true, day: '2026-04-13', number: 1, status: 'accepted' });
  assert.match(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), /- New line/);

  const failRes = await f.handlers.learnDecide({ day: '2026-04-13', number: 2, status: 'accepted' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.number, 2);
  assert.match(failRes.message, /line not found/i);

  const day = await f.handlers.learnDay({ day: '2026-04-13' });
  const p2 = day.lines.find((l: LearnLine) => l.number === 2);
  assert.equal(p2.decision.status, 'waiting');
  assert.match(p2.decision.reason, /line not found/i);
});

test('learnApplyRecs applies only waiting lines with valid recommendations and leaves others untouched', async () => {
  put('groups/alpha/guide.md', '# Alpha\n');
  recordProposalsWithRefs('2026-04-14', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Accept me' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Reject me' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Skip me' },
  ], { bank });
  explainProposals('2026-04-14', [
    { number: 1, title: 'T1', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'accept' },
    { number: 2, title: 'T2', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'reject' },
  ], { bank });

  const f = start();
  const res = await f.handlers.learnApplyRecs({ day: '2026-04-14' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.applied, [1, 2]);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.errors, []);

  const day = await f.handlers.learnDay({ day: '2026-04-14' });
  assert.equal(day.lines.find((l: LearnLine) => l.number === 1).decision.status, 'accepted');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 2).decision.status, 'rejected');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 3).decision.status, 'waiting');
});

test('learn-git caches results per HEAD without re-scanning git when HEAD is unchanged', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- One\n');
  commitAll(bank, 'one');
  const todayDay = today();

  const noFirstDay = listUnapprovedFiles({ bank, proposalsByFile: () => [] });
  assert.deepEqual(noFirstDay.files, []);
  assert.deepEqual(noFirstDay.byDay, {});

  const first = listUnapprovedFiles({ bank, firstDay: todayDay, proposalsByFile: () => [] });
  const second = listUnapprovedFiles({ bank, firstDay: todayDay, proposalsByFile: () => [] });
  assert.equal(first.head, second.head);
  assert.deepEqual(first.files, second.files);
  assert.equal(first.files.length, 1);

  const hist1 = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: todayDay, proposals: [] });
  const hist2 = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: todayDay, proposals: [] });
  assert.deepEqual(hist1, hist2);
  assert.equal(hist1.length, 1);
  assert.equal(hist1[0].unapproved, true);
});

test('gitHead reads loose ref and packed-refs directly from .git', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- One\n');
  commitAll(bank, 'one');
  const expected = gitExec(bank, 'rev-parse', 'HEAD');
  assert.equal(gitHead(bank), expected);

  gitExec(bank, 'pack-refs', '--all', '--prune');
  assert.equal(gitHead(bank), expected);
});

test('commits before firstDay show countsOnly for me.md and are never marked unapproved', () => {
  initGit(bank);
  const oldDate = '2026-01-05T10:00:00+00:00';
  put('me.md', '# Me\n- Secret old line\n');
  put('groups/alpha/guide.md', '# Alpha\n- Old guide line\n');
  gitExec(bank, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'old commit'], {
    cwd: bank,
    env: { ...process.env, GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const meHist = fileGitHistory('me.md', { bank, firstDay: '2026-04-01', proposals: [] });
  assert.equal(meHist.length, 1);
  assert.equal(meHist[0].countsOnly, true);
  assert.equal(meHist[0].added, 2);
  assert.equal(meHist[0].removed, 0);
  assert.deepEqual(meHist[0].lines, []);
  assert.equal(meHist[0].unapproved, false);

  const guideHist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals: [] });
  assert.equal(guideHist.length, 1);
  assert.equal(guideHist[0].unapproved, false);
});

test('learnDays omits days that only have outside edits and drops unapprovedCount from days', async () => {
  initGit(bank);
  const firstDay = '2026-04-01';
  recordProposalsWithRefs(firstDay, [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Proposed alpha' },
  ], { bank });

  const unapprovedDate = '2026-04-20T10:00:00+00:00';
  put('groups/beta/guide.md', '# Beta\n- Unapproved beta edit\n');
  gitExec(bank, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'beta direct edit'], {
    cwd: bank,
    env: { ...process.env, GIT_AUTHOR_DATE: unapprovedDate, GIT_COMMITTER_DATE: unapprovedDate },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const f = start();
  const res = await f.handlers.learnDays({});
  assert.equal(res.days.find((d: LearnDaySummary) => d.day === '2026-04-20'), undefined);
  const proposalDay = res.days.find((d: LearnDaySummary) => d.day === firstDay);
  assert.ok(proposalDay);
  assert.equal(proposalDay.state, 'waiting');
  assert.equal('unapprovedCount' in proposalDay, false);

  const unapprovedFile = res.files.find((x: LearnFileSummary) => x.target === 'groups/beta/guide.md');
  assert.ok(unapprovedFile);
  assert.equal(unapprovedFile.count, 0);
  assert.equal(unapprovedFile.unapproved, 1);
});

test('learnDays marks a day with a waiting failed-write line as failed', async () => {
  recordProposalsWithRefs('2026-04-21', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Retry me' },
  ], { bank });
  const dayFile = join(bank, 'groups', 'learn', '2026-04-21.jsonl');
  const line = JSON.parse(readFileSync(dayFile, 'utf8').trim());
  line.decision = { status: 'waiting', at: '2026-04-21T10:00:00.000Z', reason: 'line not found' };
  writeFileSync(dayFile, JSON.stringify(line) + '\n');

  const f = start();
  const days = await f.handlers.learnDays({});
  const d = days.days.find((x: LearnDaySummary) => x.day === '2026-04-21');
  assert.ok(d);
  assert.equal(d.state, 'failed');
  assert.equal(d.failed, 1);
});

test('statusBarSummary appends ✎N when waitingLearn > 0 and drops it at 0 without changing tone', () => {
  const none = statusBarSummary([], 0);
  assert.equal(none.text, '☾ Bank');
  assert.equal(none.tone, 'neutral');
  assert.equal(none.tooltip.includes('✎'), false);

  const withLearn = statusBarSummary([], 3);
  assert.equal(withLearn.text, '☾ Bank ✎3');
  assert.equal(withLearn.tone, 'neutral');
  assert.match(withLearn.tooltip, /✎ 3 dòng học chờ duyệt\./);

  const withWaitAndLearn = statusBarSummary([{ key: 'AL-1', lane: 'review', ownerWait: true }], 2);
  assert.equal(withWaitAndLearn.text, '☾ Bank !1 ✎2');
  assert.equal(withWaitAndLearn.tone, 'warning');
  assert.match(withWaitAndLearn.tooltip, /✎ 2 dòng học chờ duyệt\./);
});

test('openLearn and currentView track learn day/file views and stay compatible with openFile', async () => {
  const dir = tmp('plugin-ws-learn-');
  initGit(dir);
  put('groups/alpha/guide.md', '# Alpha\n');
  const f = start({ context: { workspaceId: 'w1' }, workspaces: [{ id: 'w1', path: dir, hostId: 'local' }] });
  assert.equal(await f.handlers.currentView({}), null);

  const dRes = await f.handlers.openLearn({ mode: 'day', key: '2026-04-15' });
  assert.equal(dRes.ok, true);
  assert.equal(dRes.mode, 'day');
  assert.equal(dRes.key, '2026-04-15');
  assert.deepEqual(await f.handlers.currentView({}), { kind: 'learn', mode: 'day', key: '2026-04-15', id: dRes.id });
  assert.deepEqual(f.posts.at(-1), { event: 'bank.learn', payload: { mode: 'day', key: '2026-04-15', id: dRes.id } });

  const fRes = await f.handlers.openLearn({ mode: 'file', key: 'me.md' });
  assert.equal(fRes.ok, true);
  assert.deepEqual(await f.handlers.currentView({}), { kind: 'learn', mode: 'file', key: 'me.md', id: fRes.id });

  const openRes = await f.handlers.openFile({ path: 'groups/alpha/guide.md' });
  assert.deepEqual(await f.handlers.currentView({}), { kind: 'file', path: 'groups/alpha/guide.md', id: openRes.id });
  assert.deepEqual(await f.handlers.currentFile({}), { path: 'groups/alpha/guide.md', id: openRes.id });

  for (const bad of [
    { mode: 'day', key: 'not-a-date' },
    { mode: 'file', key: '../me.md' },
    { mode: 'other', key: '2026-04-15' },
  ]) {
    await assert.rejects(() => f.handlers.openLearn(bad), { code: 'invalid_params' });
  }
});

test('status bar updates when learn proposals change', async () => {
  putTicket('alpha', 'al-1', { status: 'ready' });
  const f = start();
  await f.waitFor('statusBar.update');
  assert.equal(f.callsOf('statusBar.update').at(-1)?.params.text, '☾ Bank');

  recordProposalsWithRefs('2026-04-16', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Watch me' },
  ], { bank });
  await f.waitFor('statusBar.update', 2);
  assert.equal(f.callsOf('statusBar.update').at(-1)?.params.text, '☾ Bank ✎1');
});
