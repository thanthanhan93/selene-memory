import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmp } from '../bin/testkit.ts';
import { bank, fakeOrca, put, putTicket, resetBank } from './testkit.ts';
import { statusBarSummary } from './lib/status-bar.ts';
import { today } from '../bin/infra/time.ts';
import type { LearnDaySummary, LearnFileSummary, LearnLine, LearnSearchHit } from './protocol.ts';

const {
  explainProposals,
  learnIndexPath,
  listProposalsByFile,
  readDayProposals,
  readLearnIndex,
  recordProposalsWithRefs,
} = await import('../bin/entity/learn-proposals.ts');
const { applyDecisionsBatch } = await import('../bin/entity/learn-decisions.ts');
const { storeEvidence } = await import('../bin/entity/owner-events.ts');
const { fileGitHistory, gitHead, listUnapprovedFiles, resetLearnGitCache } = await import('./lib/learn-git.ts');
const { gitChecked } = await import('../bin/infra/git.ts');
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

function commitAllAt(dir: string, msg: string, isoDate: string) {
  gitExec(dir, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', msg], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeProposalDay(day: string, proposals: Array<Record<string, any>>) {
  const file = join(bank, 'groups', 'learn', `${day}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, proposals.map((p, i) => JSON.stringify({
    day,
    number: i + 1,
    op: 'add',
    targets: [],
    decision: { status: 'waiting' },
    ...p,
  })).join('\n') + '\n');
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
  assert.deepEqual(view.days.map((d: LearnDaySummary) => [d.day, d.kind, d.count, d.waiting, d.accepted, d.rejected, d.state]), [
    ['2026-04-02', 'learn', 2, 2, 0, 0, 'waiting'],
    ['2026-04-01', 'learn', 2, 1, 0, 1, 'partly'],
  ]);
  assert.equal(view.files[0].target, 'me.md');
  assert.deepEqual(view.files.map((x: LearnFileSummary) => [x.target, x.kind]), [
    ['me.md', 'me'],
    ['groups/alpha/guide.md', 'guide'],
    ['groups/beta/guide.md', 'guide'],
  ]);

  const filtered = await f.handlers.learnDays({ group: 'alpha' });
  assert.deepEqual(filtered.files.map((x: LearnFileSummary) => x.target), ['me.md', 'groups/alpha/guide.md']);

  const onlyMe = await f.handlers.learnDays({ group: '__me__' });
  assert.deepEqual(onlyMe.files.map((x: LearnFileSummary) => x.target), ['me.md']);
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
  assert.equal(page1.history[1].subject, 'bank: learn decision 2026-04-01#1');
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
  put('me.md', `# Me\n- ${sentinel}\n- Old rule\n\n## Newly learned\n- Public proposed rule\n- ${diskSentinel}\n`);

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
  assert.equal(file.history[0].subject, 'bank: learn decision 2026-04-11#1');
  assert.deepEqual(file.history[0].lines, [
    { sign: '+', text: '- Public proposed rule' },
  ]);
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

test('learnSearch with __me__ keeps only proposals targeting me.md and preserves meta snippets', async () => {
  recordProposalsWithRefs('2026-04-12', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- needle alpha rule', title: 'Alpha needle' },
    { op: 'add', group: 'me', target: 'me.md', text: '- plain me line', title: 'Me needle title' },
  ], { bank });

  const f = start();
  const all = await f.handlers.learnSearch({ q: 'needle' });
  assert.equal(all.total, 2);

  const me = await f.handlers.learnSearch({ q: 'needle', group: '__me__' });
  assert.equal(me.total, 1);
  assert.equal(me.results.length, 1);
  assert.equal(me.results[0].target, 'me.md');
  assert.ok(me.results[0].snippet.includes('needle title'));

  const alphaOnly = await f.handlers.learnSearch({ q: 'alpha rule', group: '__me__' });
  assert.equal(alphaOnly.total, 0);
});

test('learnSearch finds a quote that only evidence hydration supplies, the same fields the file search uses', async () => {
  const ev = storeEvidence(bank, 'claude:s1:e1', { msg: 'please stop using pineapples', before: '' });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Prefer seasonal fruit', ownerWords: '', agentReply: '' }],
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: ev }],
  }], { bank });

  const f = start();
  const fileHit = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', q: 'pineapples' });
  assert.equal(fileHit.total, 1);
  const search = await f.handlers.learnSearch({ q: 'pineapples' });
  assert.equal(search.total, 1);
  assert.equal(search.results[0].target, 'groups/alpha/guide.md');
  assert.ok(search.results[0].snippet.includes('pineapples'));
});

test('learnSearch matches a target path in the sidebar while file search stays on quote fields', async () => {
  recordProposalsWithRefs('2026-12-21', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Prefer short replies' },
    { op: 'add', group: 'beta', target: 'groups/beta/guide.md', text: '- Other note' },
  ], { bank });

  const f = start();
  const hit = await f.handlers.learnSearch({ q: 'groups/alpha/guide.md' });
  assert.equal(hit.total, 1);
  assert.equal(hit.results[0].target, 'groups/alpha/guide.md');
  assert.equal(hit.results[0].group, 'alpha');
  const fileHit = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', q: 'groups/alpha/guide.md' });
  assert.equal(fileHit.total, 0);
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
  const res = await f.handlers.learnApplyRecs({ day: '2026-04-14', numbers: [1, 2, 3] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.applied, [1, 2]);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.errors, []);

  const day = await f.handlers.learnDay({ day: '2026-04-14' });
  assert.equal(day.lines.find((l: LearnLine) => l.number === 1).decision.status, 'accepted');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 2).decision.status, 'rejected');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 3).decision.status, 'waiting');
});

test('learnApplyRecs touches only the shown numbers and leaves proposals added after the page loaded waiting', async () => {
  put('groups/alpha/guide.md', '# Alpha\n');
  recordProposalsWithRefs('2026-04-17', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Shown accept' },
  ], { bank });
  explainProposals('2026-04-17', [
    { number: 1, title: 'T1', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'accept' },
  ], { bank });

  const f = start();
  const shown = await f.handlers.learnDay({ day: '2026-04-17' });
  const numbers = shown.lines
    .filter((l: LearnLine) => l.decision.status === 'waiting' && (l.recommendation === 'accept' || l.recommendation === 'reject'))
    .map((l: LearnLine) => l.number);
  assert.deepEqual(numbers, [1]);

  recordProposalsWithRefs('2026-04-17', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Late accept' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Late reject' },
  ], { bank });
  explainProposals('2026-04-17', [
    { number: 2, title: 'T2', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'accept' },
    { number: 3, title: 'T3', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'reject' },
  ], { bank });

  const res = await f.handlers.learnApplyRecs({ day: '2026-04-17', numbers });
  assert.equal(res.ok, true);
  assert.deepEqual(res.applied, [1]);
  assert.equal(res.skipped, 0);
  assert.deepEqual(res.errors, []);

  const day = await f.handlers.learnDay({ day: '2026-04-17' });
  assert.equal(day.lines.find((l: LearnLine) => l.number === 1).decision.status, 'accepted');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 2).decision.status, 'waiting');
  assert.equal(day.lines.find((l: LearnLine) => l.number === 3).decision.status, 'waiting');
  const guide = readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8');
  assert.match(guide, /- Shown accept/);
  assert.equal(guide.includes('Late accept'), false);
});

test('learnApplyRecs requires a numbers list and ignores numbers that are decided or absent', async () => {
  put('groups/alpha/guide.md', '# Alpha\n');
  recordProposalsWithRefs('2026-04-18', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- One' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Two' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Three' },
  ], { bank });
  explainProposals('2026-04-18', [
    { number: 1, title: 'T1', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'accept' },
    { number: 2, title: 'T2', situation: 'S', rule: 'R', reason: 'Y', recommendation: 'accept' },
  ], { bank });

  const f = start();
  for (const bad of [
    { day: '2026-04-18' },
    { day: '2026-04-18', numbers: '1' },
    { day: '2026-04-18', numbers: [0] },
    { day: '2026-04-18', numbers: [1.5] },
    { day: '2026-04-18', numbers: ['1'] },
  ]) {
    await assert.rejects(() => f.handlers.learnApplyRecs(bad), { code: 'invalid_params' });
  }

  applyDecisionsBatch('2026-04-18', { numbers: [2], status: 'rejected' }, { bank });
  const res = await f.handlers.learnApplyRecs({ day: '2026-04-18', numbers: [1, 2, 3, 9] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.applied, [1]);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.errors, []);

  const missing = await f.handlers.learnApplyRecs({ day: '2026-04-19', numbers: [1] });
  assert.deepEqual(missing, { ok: true, day: '2026-04-19', applied: [], skipped: 0, errors: [] });
});

test('learn-git caches results per HEAD without re-scanning git when HEAD is unchanged', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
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
  assert.equal(hist1.length, 2);
  assert.equal(hist1[0].subject, 'one');
  assert.equal(hist1[0].unapproved, true);
  assert.equal(hist1[1].root, true);
  assert.equal(hist1[1].unapproved, false);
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
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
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

test('learnDays keeps a waiting line with a write-failure reason in waiting, not failed', async () => {
  put('groups/alpha/guide.md', '# Alpha\n- Existing\n');
  recordProposalsWithRefs('2026-04-21', [{
    op: 'edit',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '- Missing line',
    text: '- New line',
  }], { bank });
  const res = applyDecisionsBatch('2026-04-21', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(res.ok, false);

  const f = start();
  const days = await f.handlers.learnDays({});
  const d = days.days.find((x: LearnDaySummary) => x.day === '2026-04-21');
  assert.ok(d);
  assert.equal(d.waiting, 1);
  assert.equal(d.failed, 0);
  assert.equal(d.state, 'waiting');
  assert.equal(readLearnIndex({ bank }).days['2026-04-21'].failed, 0);
  const day = await f.handlers.learnDay({ day: '2026-04-21' });
  assert.equal(day.state, 'waiting');
  assert.equal(day.failed, 0);
  assert.match(day.lines[0].decision.reason || '', /line not found/);
});

test('a v3 learn-index cache with an old failed count rebuilds after upgrade', async () => {
  // Delete when no v3 learn-index cache can exist on upgraded machines.
  put('groups/alpha/guide.md', '# Alpha\n- Existing\n');
  recordProposalsWithRefs('2026-04-22', [{
    op: 'edit',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '- Missing line',
    text: '- New line',
  }], { bank });
  const res = applyDecisionsBatch('2026-04-22', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(res.ok, false);
  const dayFile = join(bank, 'groups', 'learn', '2026-04-22.jsonl');
  const st = statSync(dayFile);
  writeFileSync(learnIndexPath(bank), JSON.stringify({
    version: 3,
    days: { '2026-04-22': { count: 1, waiting: 0, accepted: 0, rejected: 0, failed: 1, size: st.size, mtimeMs: st.mtimeMs } },
    byFile: { 'groups/alpha/guide.md': [{ day: '2026-04-22', number: 1 }] },
  }));

  const f = start();
  const days = await f.handlers.learnDays({});
  const d = days.days.find((x: LearnDaySummary) => x.day === '2026-04-22');
  assert.ok(d);
  assert.equal(d.failed, 0);
  assert.equal(d.waiting, 1);
  assert.equal(d.state, 'waiting');
  const day = await f.handlers.learnDay({ day: '2026-04-22' });
  assert.equal(day.state, 'waiting');
  assert.equal(day.failed, 0);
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

  const nRes = await f.handlers.openLearn({ mode: 'day', key: '2026-04-15', number: 3, notifyOnly: true });
  assert.equal(nRes.number, 3);
  assert.deepEqual(await f.handlers.currentView({}), { kind: 'learn', mode: 'day', key: '2026-04-15', id: nRes.id, number: 3 });
  assert.deepEqual(f.posts.at(-1), { event: 'bank.learn', payload: { mode: 'day', key: '2026-04-15', id: nRes.id, number: 3, notifyOnly: true } });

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

test('Bank-Learn trailer commits are marked learn, keep diff lines, and are never flagged unapproved', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  put('groups/alpha/guide.md', '# Alpha\n- Trailer rule\n');
  gitExec(bank, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'learn: apply', '-m', 'Bank-Learn: 2026-12-28#4'], { cwd: bank, stdio: ['ignore', 'pipe', 'pipe'] });
  const firstDay = today();

  const hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay, proposals: [] });
  assert.equal(hist.length, 2);
  assert.equal(hist[0].learn, true);
  assert.equal(hist[0].unapproved, false);
  assert.equal(hist[0].added, 1);
  assert.equal(hist[0].removed, 0);
  assert.deepEqual(hist[0].lines, [{ sign: '+', text: '- Trailer rule' }]);
  assert.equal(hist[1].root, true);
  assert.equal(hist[1].unapproved, false);

  const unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  assert.deepEqual(unapp.files, []);
  assert.deepEqual(unapp.byDay, {});
});

test('a Bank-Learn line followed by another paragraph is recognized, and a mention inside a sentence is not', () => {
  initGit(bank);
  const firstDay = '2026-04-01';
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  put('groups/alpha/guide.md', '# Alpha\n- Learned rule\n');
  commitAllAt(bank, 'learn: apply\n\nBank-Learn: 2026-04-19#4\n\nA later paragraph.', '2026-04-20T10:00:00+00:00');
  put('groups/alpha/guide.md', '# Alpha\n- Learned rule\n- Outside edit\n');
  commitAllAt(bank, 'outside edit\n\nFollows Bank-Learn: 2026-04-19#4', '2026-04-21T10:00:00+00:00');

  const hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay, proposals: [] });
  assert.deepEqual(hist.map(c => [c.subject, c.learn === true, c.unapproved]), [
    ['outside edit', false, true],
    ['learn: apply', true, false],
    ['init', false, false],
  ]);

  const unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  assert.deepEqual(Object.keys(unapp.byDay), ['2026-04-21']);
});

test('root commits are excluded from unapproved detection and report added/removed with empty lines', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- Root line\n');
  commitAll(bank, 'init');
  const firstDay = today();

  const hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay, proposals: [] });
  assert.equal(hist.length, 1);
  assert.equal(hist[0].root, true);
  assert.equal(hist[0].unapproved, false);
  assert.deepEqual(hist[0].lines, []);
  assert.equal(hist[0].added, 2);
  assert.equal(hist[0].removed, 0);

  const unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  assert.deepEqual(unapp.files, []);
  assert.deepEqual(unapp.byDay, {});
});

test('2A direction-aware matching approves accepted ops, flags reverts, and respects decision dates', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- Keep\n- Old rule\n- Delete me\n');
  commitAll(bank, 'init');
  const decisionAt = '2026-04-10T10:00:00.000Z';
  writeProposalDay('2026-04-10', [
    { op: 'add', decision: { status: 'accepted', at: decisionAt }, targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Accepted add' }] },
    { op: 'edit', decision: { status: 'accepted', at: decisionAt }, targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old rule', text: '- New rule' }] },
    { op: 'delete', decision: { status: 'accepted', at: decisionAt }, targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Delete me' }] },
    { op: 'add', decision: { status: 'accepted', at: decisionAt }, targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Same day rule' }] },
  ]);
  const proposals = listProposalsByFile('groups/alpha/guide.md', { bank });

  put('groups/alpha/guide.md', '# Alpha\n- Keep\n- Accepted add\n- New rule\n');
  commitAllAt(bank, 'approved edit', '2026-04-11T10:00:00+00:00');
  let hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals });
  assert.equal(hist.find(c => c.subject === 'approved edit')?.unapproved, false);

  put('groups/alpha/guide.md', '# Alpha\n- Keep\n- New rule\n');
  commitAllAt(bank, 'revert accepted add', '2026-04-12T10:00:00+00:00');
  hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals });
  assert.equal(hist.find(c => c.subject === 'revert accepted add')?.unapproved, true);

  put('groups/alpha/guide.md', '# Alpha\n- Keep\n- New rule\n- Accepted add\n');
  commitAllAt(bank, 'edit before decision date', '2026-04-09T10:00:00+00:00');
  hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals });
  assert.equal(hist.find(c => c.subject === 'edit before decision date')?.unapproved, true);

  put('groups/alpha/guide.md', '# Alpha\n- Keep\n- New rule\n- Accepted add\n- Same day rule\n');
  commitAllAt(bank, 'same day decision', '2026-04-10T10:00:00+00:00');
  hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals });
  assert.equal(hist.find(c => c.subject === 'same day decision')?.unapproved, false);

  const unapp = listUnapprovedFiles({ bank, firstDay: '2026-04-01', proposalsByFile: () => proposals });
  assert.equal(unapp.files.length, 1);
  assert.equal(unapp.files[0].target, 'groups/alpha/guide.md');
  assert.equal(unapp.files[0].unapprovedCount, 2);
  assert.deepEqual(Object.keys(unapp.byDay).sort(), ['2026-04-09', '2026-04-12']);
});

test('blank diff lines and the auto-inserted ## Newly learned heading are ignored when deciding unapproved', () => {
  initGit(bank);
  put('me.md', '# Me\n');
  commitAll(bank, 'init');
  put('me.md', '# Me\n\n## Newly learned\n');
  commitAllAt(bank, 'snapshot heading', '2026-06-01T10:00:00+00:00');
  const firstDay = '2026-04-01';

  let hist = fileGitHistory('me.md', { bank, firstDay, proposals: [] });
  assert.equal(hist[0].subject, 'snapshot heading');
  assert.equal(hist[0].unapproved, false);

  put('me.md', '# Me\n\n## Newly learned\n- Unapproved line\n');
  commitAllAt(bank, 'snapshot sneaky', '2026-06-02T10:00:00+00:00');
  hist = fileGitHistory('me.md', { bank, firstDay, proposals: [] });
  assert.equal(hist[0].subject, 'snapshot sneaky');
  assert.equal(hist[0].unapproved, true);

  const unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  assert.equal(unapp.files.length, 1);
  assert.equal(unapp.files[0].unapprovedCount, 1);
  assert.deepEqual(Object.keys(unapp.byDay), ['2026-06-02']);
});

test('learnDays reads kind and accepted/rejected from index or proposals, hides empty files, and pins me.md', async () => {
  recordProposalsWithRefs('2026-12-27', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Alpha rule' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Alpha rule two' },
    { op: 'add', group: 'me', target: 'me.md', text: '- Me rule' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/howto/docs.md', text: '- Docs rule' },
  ], { bank });
  applyDecisionsBatch('2026-12-27', { numbers: [1], status: 'accepted' }, { bank });
  applyDecisionsBatch('2026-12-27', { numbers: [2], status: 'rejected' }, { bank });
  writeProposalDay('2026-12-28', [
    { op: 'add', kind: 'tidy', decision: { status: 'accepted', at: '2026-12-28T10:00:00.000Z' }, targets: [{ group: 'alpha', target: 'groups/alpha/howto/docs.md', text: '- Tidy rule' }] },
  ]);
  writeProposalDay('2026-12-29', [
    { op: 'add', kind: 'tidy', decision: { status: 'waiting' }, targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Waiting rule' }] },
  ]);
  readLearnIndex({ bank });
  const idxPath = join(bank, '.cache', 'learn-index.json');
  const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
  idx.days['2026-12-29'] = { ...idx.days['2026-12-29'], kind: 'tidy', accepted: 2, rejected: 3 };
  idx.byFile['groups/empty/guide.md'] = [];
  writeFileSync(idxPath, JSON.stringify(idx) + '\n');

  const f = start();
  const view = await f.handlers.learnDays({});
  assert.deepEqual(view.days.map((d: LearnDaySummary) => [d.day, d.kind, d.count, d.waiting, d.accepted, d.rejected]), [
    ['2026-12-29', 'tidy', 1, 1, 2, 3],
    ['2026-12-28', 'tidy', 1, 0, 1, 0],
    ['2026-12-27', 'learn', 4, 2, 1, 1],
  ]);
  assert.deepEqual(view.files.map((x: LearnFileSummary) => [x.target, x.kind]), [
    ['me.md', 'me'],
    ['groups/alpha/guide.md', 'guide'],
    ['groups/alpha/howto/docs.md', 'howto'],
  ]);
  assert.equal(view.files.some((x: LearnFileSummary) => x.target === 'groups/empty/guide.md'), false);

  const alpha = await f.handlers.learnDays({ group: 'alpha' });
  assert.deepEqual(alpha.files.map((x: LearnFileSummary) => x.target), [
    'me.md',
    'groups/alpha/guide.md',
    'groups/alpha/howto/docs.md',
  ]);
  const onlyMe = await f.handlers.learnDays({ group: '__me__' });
  assert.deepEqual(onlyMe.files.map((x: LearnFileSummary) => x.target), ['me.md']);
});

test('one damaged day file keeps healthy days usable across learnDays, learnSearch, learnFile, learnDay and learnDecide', async () => {
  put('groups/alpha/guide.md', '# Alpha\n');
  recordProposalsWithRefs('2026-04-20', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Healthy needle rule', title: 'Healthy needle' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Healthy second rule', title: 'Healthy second' },
  ], { bank });
  const damagedDay = '2026-04-19';
  const damagedFile = join(bank, 'groups', 'learn', `${damagedDay}.jsonl`);
  mkdirSync(dirname(damagedFile), { recursive: true });
  writeFileSync(damagedFile, '{"day":"2026-04-19"}\n{oops\n');

  const f = start();
  const view = await f.handlers.learnDays({});
  assert.equal(view.neverRun, false);
  const summary = (day: string) => view.days.find((d: LearnDaySummary) => d.day === day);
  assert.deepEqual(
    [summary('2026-04-20').state, summary('2026-04-20').count, summary('2026-04-20').waiting],
    ['waiting', 2, 2]
  );
  const damaged = summary(damagedDay);
  assert.equal(damaged.state, 'failed');
  assert.ok(damaged.failed >= 1);
  assert.equal(damaged.count, 0);
  assert.equal(damaged.waiting, 0);
  assert.equal(view.totalWaiting, 2);
  assert.deepEqual(view.files.map((x: LearnFileSummary) => x.target), ['groups/alpha/guide.md']);

  const search = await f.handlers.learnSearch({ q: 'needle' });
  assert.equal(search.total, 1);
  assert.equal(search.results[0].day, '2026-04-20');

  const file = await f.handlers.learnFile({ target: 'groups/alpha/guide.md' });
  assert.equal(file.total, 2);

  await assert.rejects(() => f.handlers.learnDay({ day: damagedDay }), /invalid JSON/);

  rmSync(learnIndexPath(bank), { force: true });
  const decided = await f.handlers.learnDecide({ day: '2026-04-20', number: 1, status: 'accepted' });
  assert.deepEqual(decided, { ok: true, day: '2026-04-20', number: 1, status: 'accepted' });
  assert.match(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), /- Healthy needle rule/);
  const day = await f.handlers.learnDay({ day: '2026-04-20' });
  const p1 = day.lines.find((l: LearnLine) => l.number === 1);
  assert.equal(p1.decision.status, 'accepted');
});

test('learnFile filters status and q, returns statusCounts, and paginates git history with historyHasMore', async () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  for (let i = 1; i <= 4; i++) {
    put('groups/alpha/guide.md', `# Alpha\n- Edit ${i}\n`);
    commitAll(bank, `edit ${i}`);
  }
  recordProposalsWithRefs('2026-12-20', [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Alpha accepted needle', title: 'Deploy alpha', situation: 'Situation one', rule: 'Rule one', reason: 'Reason one', ownerWords: 'ownerword' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Beta rejected', title: 'Beta title' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Gamma waiting', title: 'Gamma title' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old needle', text: '- New text', title: 'Edit title' },
  ], { bank });
  applyDecisionsBatch('2026-12-20', { numbers: [1], status: 'accepted' }, { bank });
  applyDecisionsBatch('2026-12-20', { numbers: [2], status: 'rejected' }, { bank });
  applyDecisionsBatch('2026-12-20', { numbers: [4], status: 'accepted' }, { bank });

  const f = start();
  const all = await f.handlers.learnFile({ target: 'groups/alpha/guide.md' });
  assert.equal(all.total, 4);
  assert.equal(all.fileTotal, 4);
  assert.deepEqual(all.statusCounts, { all: 4, accepted: 2, rejected: 1, waiting: 1 });
  assert.deepEqual(all.lines.map((p: LearnLine) => p.number), [1, 2, 3, 4]);

  const accepted = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', status: 'accepted' });
  assert.equal(accepted.total, 2);
  assert.deepEqual(accepted.lines.map((p: LearnLine) => p.number), [1, 4]);
  assert.deepEqual(accepted.statusCounts, { all: 4, accepted: 2, rejected: 1, waiting: 1 });
  const rejected = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', status: 'rejected' });
  assert.deepEqual(rejected.lines.map((p: LearnLine) => p.number), [2]);
  const waiting = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', status: 'waiting' });
  assert.deepEqual(waiting.lines.map((p: LearnLine) => p.number), [3]);

  const byTitle = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', q: 'deploy' });
  assert.deepEqual(byTitle.lines.map((p: LearnLine) => p.number), [1]);
  assert.equal(byTitle.fileTotal, 4);
  const byOwner = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', q: 'OWNERWORD' });
  assert.deepEqual(byOwner.lines.map((p: LearnLine) => p.number), [1]);
  const byBefore = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', q: 'OLD NEEDLE' });
  assert.deepEqual(byBefore.lines.map((p: LearnLine) => p.number), [4]);
  assert.equal(byBefore.statusCounts.all, 1);

  const capped = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', status: 'accepted', offset: 0, limit: 1 });
  assert.deepEqual(capped.lines.map((p: LearnLine) => p.number), [1]);
  assert.equal(capped.hasMore, true);
  const pageTwo = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', status: 'accepted', offset: 1, limit: 1 });
  assert.deepEqual(pageTwo.lines.map((p: LearnLine) => p.number), [4]);
  assert.equal(pageTwo.hasMore, false);

  const gitPage1 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 0, gitLimit: 2 });
  assert.equal(gitPage1.history.length, 2);
  assert.equal(gitPage1.historyHasMore, true);
  assert.equal(gitPage1.history[0].subject, 'bank: learn decision 2026-12-20#4');
  assert.equal(typeof gitPage1.history[0].added, 'number');
  assert.equal(typeof gitPage1.history[0].removed, 'number');
  const gitPage2 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 2, gitLimit: 2 });
  assert.equal(gitPage2.history.length, 2);
  assert.equal(gitPage2.historyHasMore, true);
  assert.equal(gitPage2.history[0].subject, 'edit 4');
  const gitPage3 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 4, gitLimit: 2 });
  assert.equal(gitPage3.history.length, 2);
  assert.equal(gitPage3.historyHasMore, true);
  assert.equal(gitPage3.history[0].subject, 'edit 2');
  const gitPage4 = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 6, gitLimit: 2 });
  assert.equal(gitPage4.history.length, 1);
  assert.equal(gitPage4.historyHasMore, false);
  assert.equal(gitPage4.history[0].subject, 'init');
  const gitClamped = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 0, gitLimit: 0 });
  assert.equal(gitClamped.history.length, 1);
  const gitAll = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', gitOffset: 0, gitLimit: 999 });
  assert.equal(gitAll.history.length, 7);
  assert.equal(gitAll.historyHasMore, false);
});

test('learnFile nextMonth names the month of the next page only when that whole page shares one month', async () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  for (const day of ['2026-12-20', '2026-12-19', '2026-12-18', '2026-11-28', '2026-11-27']) {
    recordProposalsWithRefs(day, [
      { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: `- Rule ${day}` },
    ], { bank });
  }

  const f = start();
  const spansMonths = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 2 });
  assert.equal(spansMonths.hasMore, true);
  assert.equal(spansMonths.nextMonth, null);
  const oneMonth = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 3 });
  assert.equal(oneMonth.hasMore, true);
  assert.equal(oneMonth.nextMonth, '2026-11');
  const lastPage = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 5 });
  assert.equal(lastPage.hasMore, false);
  assert.equal(lastPage.nextMonth, null);
});

test('learnFile nextMonth measures the next page by nextLimit when the UI asks for a larger page', async () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  const days: string[] = [];
  for (let i = 20; i >= 1; i--) days.push(`2026-12-${String(i).padStart(2, '0')}`);
  for (let i = 30; i >= 21; i--) days.push(`2026-11-${String(i).padStart(2, '0')}`);
  for (const day of days) {
    recordProposalsWithRefs(day, [
      { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: `- Rule ${day}` },
    ], { bank });
  }

  const f = start();
  const spansMonths = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 10, nextLimit: 20 });
  assert.equal(spansMonths.hasMore, true);
  assert.equal(spansMonths.nextMonth, null);
  const oneMonth = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 25, nextLimit: 20 });
  assert.equal(oneMonth.nextMonth, '2026-11');
  const fallback = await f.handlers.learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 10, nextLimit: 0 });
  assert.equal(fallback.nextMonth, '2026-12');
});

test('learnDay edits dedupe adds by normalized text and shared undo reverts once', async () => {
  put('me.md', '# Me\n- Existing\n');
  recordProposalsWithRefs('2026-04-22', [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'me.md', text: '- Same rule' },
      { group: 'beta', target: 'me.md', text: 'Same rule' },
      { group: 'gamma', target: 'me.md', text: '- same   RULE' },
    ],
  }], { bank });
  const f = start();
  const before = readFileSync(join(bank, 'me.md'), 'utf8');
  const day = await f.handlers.learnDay({ day: '2026-04-22' });
  assert.equal(day.lines[0].targets.length, 3);
  assert.equal(day.lines[0].edits.length, 1);
  assert.equal(day.lines[0].edits[0].group, 'alpha');
  assert.equal(day.lines[0].edits[0].text, '- Same rule');

  applyDecisionsBatch('2026-04-22', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- Existing\n- Same rule\n');
  const accepted = await f.handlers.learnDay({ day: '2026-04-22' });
  assert.equal(accepted.lines[0].edits.length, 1);
  assert.equal(accepted.lines[0].edits[0].group, 'alpha');

  applyDecisionsBatch('2026-04-22', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), before);
});

test('learnDay edits keep dash-differentiated edits distinct and undo restores both', async () => {
  put('me.md', '# Me\n- Old\nOld\n');
  writeProposalDay('2026-04-23', [{
    op: 'edit',
    targets: [
      { group: 'alpha', target: 'me.md', before: 'Old', text: 'New' },
      { group: 'beta', target: 'me.md', before: '- Old', text: '- New' },
      { group: 'gamma', target: 'me.md', before: '- Old', text: '- New' },
    ],
  }]);
  const f = start();
  const before = readFileSync(join(bank, 'me.md'), 'utf8');
  const day = await f.handlers.learnDay({ day: '2026-04-23' });
  assert.equal(day.lines[0].targets.length, 3);
  assert.deepEqual(day.lines[0].edits.map((e: any) => [e.before, e.text]), [['Old', 'New'], ['- Old', '- New']]);

  applyDecisionsBatch('2026-04-23', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- New\nNew\n');

  applyDecisionsBatch('2026-04-23', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), before);
});

test('learnDay edits skip unmatched case-variants when >=2 distinct lines match', async () => {
  put('me.md', '# Me\n- Old\nOld\n');
  writeProposalDay('2026-04-29', [{
    op: 'edit',
    targets: [
      { group: 'alpha', target: 'me.md', before: 'Old', text: 'New' },
      { group: 'beta', target: 'me.md', before: '- Old', text: '- New' },
      { group: 'gamma', target: 'me.md', before: 'OLD', text: 'NEW' },
    ],
  }]);
  const f = start();
  const before = readFileSync(join(bank, 'me.md'), 'utf8');
  const day = await f.handlers.learnDay({ day: '2026-04-29' });
  assert.deepEqual(day.lines[0].edits.map((e: any) => [e.before, e.text]), [['Old', 'New'], ['- Old', '- New']]);

  const accepted = applyDecisionsBatch('2026-04-29', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.results[0].message, undefined);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- New\nNew\n');

  const undone = applyDecisionsBatch('2026-04-29', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(undone.ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), before);
});

test('undo of a collapsed bullet and plain edit restores the original bullet line', async () => {
  const day = '2026-05-23';
  const guide = 'groups/alpha/guide.md';
  const start0 = { 'me.md': '# Me\n- Old\n', [guide]: '# Alpha\n  - Old\n- Keep\n' };
  for (const [path, content] of Object.entries(start0)) put(path, content);
  recordProposalsWithRefs(day, Object.keys(start0).flatMap(target => [
    { op: 'edit', group: 'alpha', target, before: 'Old', text: 'New' },
    { op: 'edit', group: 'beta', target, before: '- Old', text: '- New' },
  ]), { bank });
  const read = () => Object.fromEntries(Object.keys(start0).map(path => [path, readFileSync(join(bank, path), 'utf8')]));

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2], status: 'accepted' }, { bank }).ok, true);
  assert.deepEqual(read(), { 'me.md': '# Me\nNew\n', [guide]: '# Alpha\nNew\n- Keep\n' });
  const f = start();
  const card = await f.handlers.learnDay({ day });

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2], status: 'waiting' }, { bank }).ok, true);
  assert.deepEqual(read(), start0);
  assert.deepEqual(card.lines.map((l: LearnLine) => l.edits?.map(e => [e.before, e.text])), [[['- Old', 'New']], [['  - Old', 'New']]]);
});

test('case-variant delete removes the spelling the file has and undo restores that spelling', async () => {
  const day = '2026-05-24';
  const guide = 'groups/alpha/guide.md';
  put(guide, '# Alpha\n- Keep\n- Old\n');
  put('me.md', '# Me\n\n## Newly learned\n- Keep\n- Old\n');
  recordProposalsWithRefs(day, [guide, 'me.md'].flatMap(target => [
    { op: 'delete', group: 'alpha', target, before: '- old', text: '' },
    { op: 'delete', group: 'beta', target, before: '- Old', text: '' },
  ]), { bank });
  const stored = readDayProposals(day, { bank });
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map(p => p.targets.length), [2, 2]);
  const f = start();
  const waitingCard = await f.handlers.learnDay({ day });
  assert.deepEqual(waitingCard.lines.map((l: LearnLine) => [l.targets.length, l.edits?.length]), [[2, 1], [2, 1]]);
  const read = () => [guide, 'me.md'].map(path => readFileSync(join(bank, path), 'utf8'));
  const before = read();

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2], status: 'accepted' }, { bank }).ok, true);
  assert.deepEqual(read(), ['# Alpha\n- Keep\n', '# Me\n\n## Newly learned\n- Keep\n']);
  const card = await f.handlers.learnDay({ day });
  assert.deepEqual(card.lines.map((l: LearnLine) => l.edits?.map(e => [e.before, e.text])), [[['- Old', '']], [['- Old', '']]]);

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2], status: 'rejected' }, { bank }).ok, true);
  assert.deepEqual(read(), before);
});

test('case-variant edit replaces the spelling the file has with the first new text', () => {
  const day = '2026-05-25';
  const guide = 'groups/alpha/guide.md';
  put(guide, '# Alpha\n- Old line\n');
  put('me.md', '# Me\n- Old line\n');
  recordProposalsWithRefs(day, [guide, 'me.md'].flatMap(target => [
    { op: 'edit', group: 'alpha', target, before: '- old line', text: '- Use API' },
    { op: 'edit', group: 'beta', target, before: '- Old line', text: '- Use api' },
  ]), { bank });
  const stored = readDayProposals(day, { bank });
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map(p => p.targets.length), [2, 2]);
  const read = () => [guide, 'me.md'].map(path => readFileSync(join(bank, path), 'utf8'));
  const before = read();

  const accepted = applyDecisionsBatch(day, { numbers: [1, 2], status: 'accepted' }, { bank });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.results.map((r: { message?: string }) => r.message), [undefined, undefined]);
  assert.deepEqual(read(), ['# Alpha\n- Use API\n', '# Me\n- Use API\n']);

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2], status: 'rejected' }, { bank }).ok, true);
  assert.deepEqual(read(), before);
});

test('undo of a delete that found no line to remove adds nothing', async () => {
  const day = '2026-05-30';
  const guide = 'groups/alpha/guide.md';
  put(guide, '# Alpha\n- Keep\n');
  recordProposalsWithRefs(day, [{ op: 'delete', group: 'alpha', target: guide, before: '- Gone', text: '' }], { bank });
  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'accepted' }, { bank }).ok, true);
  const f = start();
  const card = await f.handlers.learnDay({ day });
  assert.deepEqual(card.lines[0].edits.map((e: any) => e.before), ['- Gone']);
  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'waiting' }, { bank }).ok, true);
  assert.equal(readFileSync(join(bank, guide), 'utf8'), '# Alpha\n- Keep\n');
});

test('undo of repeated group-scoped edits puts each original line back in its own place', () => {
  initGit(bank);
  const guide = 'groups/alpha/guide.md';
  const read = () => readFileSync(join(bank, guide), 'utf8');
  const repeat = [
    { group: 'alpha', target: guide, before: '- Old', text: '- New' },
    { group: 'beta', target: guide, before: '- Old', text: '- New' },
  ];
  const plain = repeat.map(t => ({ ...t, before: 'Old' }));
  put('me.md', '# Me\n');
  for (const [day, targets, content] of [
    ['2026-05-26', repeat, '# Alpha\nOld\n- Old\n'],
    ['2026-05-27', repeat, '# Alpha\n- Old\nOld\n'],
    ['2026-05-28', plain, '# Alpha\n- Old\n'],
    ['2026-06-01', [{ ...repeat[0], before: '- old' }, ...repeat], '# Alpha\nOld\n- Old\n'],
    ['2026-06-02', [{ ...repeat[0], before: '- Old B' }, { ...repeat[0], before: '- Old A' }], '# Alpha\n- Old A\n- Old B\n'],
  ] as const) {
    put(guide, content);
    commitAll(bank, `baseline ${day}`);
    recordProposalsWithRefs(day, [{ op: 'edit', targets }], { bank });
    assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'accepted' }, { bank }).ok, true);
    assert.equal(read().includes('Old'), false);
    const undone = applyDecisionsBatch(day, { numbers: [1], status: 'rejected' }, { bank });
    assert.equal(undone.results[0].message, undefined);
    assert.equal(read(), content);
  }
});

test('bullet and plain spellings of one delete are one edit on the card and the writer', async () => {
  const day = '2026-05-29';
  const guide = 'groups/alpha/guide.md';
  put(guide, '# Alpha\n- Keep\n- Same\n');
  recordProposalsWithRefs(day, [
    { op: 'delete', group: 'alpha', target: guide, text: 'Same' },
    { op: 'delete', group: 'beta', target: guide, text: '- Same' },
  ], { bank });
  const f = start();
  const card = await f.handlers.learnDay({ day });
  assert.deepEqual(card.lines.map((l: LearnLine) => [l.targets.length, l.edits?.length]), [[2, 1]]);
  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'accepted' }, { bank }).ok, true);
  assert.equal(readFileSync(join(bank, guide), 'utf8'), '# Alpha\n- Keep\n');
  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'rejected' }, { bank }).ok, true);
  assert.equal(readFileSync(join(bank, guide), 'utf8'), '# Alpha\n- Keep\n- Same\n');
});

test('learnDay edits dedupe identical deletes and undo succeeds on the shared list', async () => {
  put('me.md', '# Me\n- Same\n- Same\n- Rule\n');
  writeProposalDay('2026-04-24', [{
    op: 'delete',
    targets: [
      { group: 'alpha', target: 'me.md', text: '- Same' },
      { group: 'beta', target: 'me.md', text: '- Same' },
      { group: 'gamma', target: 'me.md', text: 'Rule' },
    ],
  }]);
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-04-24' });
  assert.equal(day.lines[0].targets.length, 3);
  assert.deepEqual(day.lines[0].edits.map((e: any) => e.text), ['- Same', 'Rule']);

  applyDecisionsBatch('2026-04-24', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- Same\n');

  const undone = applyDecisionsBatch('2026-04-24', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(undone.ok, true);
  const restored = readFileSync(join(bank, 'me.md'), 'utf8');
  assert.ok(restored.includes('- Same'));
  assert.ok(restored.includes('- Rule'));
});

test('learnDay edits expose stored rejected adds and missing-line edits without predicting file content', async () => {
  put('me.md', '# Me\n- Existing\n');
  writeProposalDay('2026-04-25', [
    { op: 'add', decision: { status: 'rejected' }, targets: [{ group: 'alpha', target: 'me.md', text: '- Existing' }] },
    { op: 'edit', targets: [{ group: 'alpha', target: 'me.md', before: 'Missing', text: 'New' }] },
  ]);
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-04-25' });
  assert.equal(day.lines[0].edits.length, 1);
  assert.equal(day.lines[0].edits[0].text, '- Existing');
  assert.equal(day.lines[1].edits.length, 1);
  assert.equal(day.lines[1].edits[0].before, 'Missing');
  assert.equal(day.lines[1].edits[0].text, 'New');
  const res = applyDecisionsBatch('2026-04-25', { numbers: [2], status: 'accepted' }, { bank });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].ok, false);
  assert.ok(res.results[0].message);
});

test('learnDay edits for group-scoped proposals keep every duplicate the writer applies', async () => {
  put('groups/alpha/guide.md', '# Guide\n- Old\n');
  writeProposalDay('2026-04-26', [{
    op: 'edit',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' },
      { group: 'beta', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' },
    ],
  }]);
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-04-26' });
  assert.equal(day.lines[0].targets.length, 2);
  assert.equal(day.lines[0].edits.length, 2);
});

test('rejected legacy accepted adds remove every case-distinct spelling the old writer wrote', () => {
  put('me.md', '# Me\n## Newly learned\n- Use API\n- Use api\n');
  writeProposalDay('2026-04-27', [{
    op: 'add',
    decision: { status: 'accepted' },
    targets: [
      { group: 'alpha', target: 'me.md', text: '- Use API' },
      { group: 'beta', target: 'me.md', text: '- Use api' },
    ],
  }]);
  const res = applyDecisionsBatch('2026-04-27', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n');
});

test('invalid stored proposal targets are rejected instead of accepted as a no-op', () => {
  put('me.md', '# Me\n');
  writeProposalDay('2026-04-28', [{
    op: 'add',
    targets: [null],
  }]);
  const res = applyDecisionsBatch('2026-04-28', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].ok, false);
  assert.match(res.results[0].message || '', /invalid proposal target/);
});

test('removing a --- content line is counted and marked as an outside edit', () => {
  initGit(bank);
  const firstDay = '2026-04-01';
  put('groups/alpha/guide.md', '# Alpha\n---\n- Old\n');
  commitAll(bank, 'init');
  put('groups/alpha/guide.md', '# Alpha\n- Old\n');
  commitAllAt(bank, 'remove separator', '2026-04-20T10:00:00+00:00');

  const hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay, proposals: [] });
  const entry = hist.find(c => c.subject === 'remove separator');
  assert.ok(entry);
  assert.equal(entry.added, 0);
  assert.equal(entry.removed, 1);
  assert.deepEqual(entry.lines, [{ sign: '-', text: '---' }]);
  assert.equal(entry.unapproved, true);

  const unapp = listUnapprovedFiles({ bank, firstDay });
  assert.equal(unapp.files.length, 1);
  assert.equal(unapp.files[0].target, 'groups/alpha/guide.md');
  assert.equal(unapp.files[0].unapprovedCount, 1);
  assert.equal(unapp.byDay['2026-04-20']?.length, 1);
  assert.deepEqual(unapp.byDay['2026-04-20'][0].lines, [{ sign: '-', text: '---' }]);
});

test('outside edits stay reported when the whole history log is larger than one git log buffer', () => {
  initGit(bank);
  const firstDay = '2026-04-01';
  put('groups/alpha/guide.md', '# Alpha\n');
  put('groups/big/guide.md', '# Big\n');
  commitAll(bank, 'init');

  const msgFile = join(tmp('learn-log-msg-'), 'message.txt');
  writeFileSync(msgFile, `bulk edit\n\n${'x'.repeat(16 * 1024)}\n`);
  put('groups/big/guide.md', '# Big\n- bulk line\n');
  gitExec(bank, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-F', msgFile], { cwd: bank, stdio: ['ignore', 'pipe', 'pipe'] });

  put('groups/alpha/guide.md', '# Alpha\n- Outside edit\n');
  commitAllAt(bank, 'outside edit', '2026-04-20T10:00:00+00:00');

  const saved = process.env.BANK_SYNC_GIT_MAX_BUFFER_BYTES;
  process.env.BANK_SYNC_GIT_MAX_BUFFER_BYTES = '4096';
  let hist;
  let unapp;
  let over;
  try {
    over = gitChecked('log', '--format=%B', '--grep=bulk edit', { cwd: bank });
    hist = fileGitHistory('groups/alpha/guide.md', { bank, firstDay, proposals: [] });
    unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  } finally {
    if (saved === undefined) delete process.env.BANK_SYNC_GIT_MAX_BUFFER_BYTES;
    else process.env.BANK_SYNC_GIT_MAX_BUFFER_BYTES = saved;
  }

  assert.equal(over.ok, false);
  assert.equal(hist.find(c => c.subject === 'outside edit')?.unapproved, true);
  assert.equal(unapp.files.find(x => x.target === 'groups/alpha/guide.md')?.unapprovedCount, 1);
  assert.deepEqual(unapp.byDay['2026-04-20']?.[0]?.lines, [{ sign: '+', text: '- Outside edit' }]);
});

test('outside edits older than one log page stay reported', async () => {
  initGit(bank);
  const firstDay = '2026-04-01';
  put('groups/alpha/guide.md', '# Alpha\n');
  commitAll(bank, 'init');
  recordProposalsWithRefs(firstDay, [{
    op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Rule 1',
  }], { bank });
  put('groups/alpha/guide.md', '# Alpha\n- Old outside edit\n');
  commitAllAt(bank, 'old outside edit', '2026-04-20T10:00:00+00:00');
  const ref = gitExec(bank, 'symbolic-ref', 'HEAD');
  const base = gitExec(bank, 'rev-parse', 'HEAD');
  let stream = '';
  for (let i = 1; i <= 51; i++) {
    const msg = `bank: learn decision 2026-05-01#${i}\n\nBank-Learn: 2026-05-01#${i}\n`;
    const content = `# Alpha\n- Rule ${i}\n`;
    stream += `commit ${ref}\nmark :${i}\ncommitter Test User <test@example.com> 1777597200 +0000\ndata ${Buffer.byteLength(msg)}\n${msg}`;
    stream += `from ${i === 1 ? base : `:${i - 1}`}\n`;
    stream += `M 100644 inline groups/alpha/guide.md\ndata ${Buffer.byteLength(content)}\n${content}\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: bank, input: stream, stdio: ['pipe', 'pipe', 'pipe'] });

  const unapp = listUnapprovedFiles({ bank, firstDay, proposalsByFile: () => [] });
  assert.equal(unapp.files.find(x => x.target === 'groups/alpha/guide.md')?.unapprovedCount, 1);
  assert.deepEqual(unapp.byDay['2026-04-20']?.[0]?.lines, [{ sign: '+', text: '- Old outside edit' }]);

  const f = start();
  const days = await f.handlers.learnDays({});
  assert.equal(days.files.find((x: LearnFileSummary) => x.target === 'groups/alpha/guide.md')?.unapproved, 1);
  const day = await f.handlers.learnDay({ day: '2026-04-20' });
  assert.equal(day.unapproved.length, 1);
  assert.equal(day.unapproved[0].target, 'groups/alpha/guide.md');
});

test('a failed git history read is reported and not cached as an empty result', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- Outside edit\n');
  commitAll(bank, 'init');
  writeFileSync(join(bank, '.git', gitExec(bank, 'symbolic-ref', 'HEAD')), `${'a'.repeat(40)}\n`);

  const readUnapproved = () => listUnapprovedFiles({ bank, firstDay: '2026-04-01', proposalsByFile: () => [] });
  assert.throws(readUnapproved, /git log failed/);
  assert.throws(readUnapproved, /git log failed/);
  assert.throws(() => fileGitHistory('groups/alpha/guide.md', { bank, firstDay: '2026-04-01', proposals: [] }), /git log failed/);
});

test('recorded add undo keeps a later case variant and fails atomically on a hand-edited line', () => {
  put('me.md', '# Me\n- Existing\n');
  recordProposalsWithRefs('2026-05-02', [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'me.md', text: '- Use API' },
      { group: 'beta', target: 'me.md', text: '- Use api' },
    ],
  }], { bank });
  applyDecisionsBatch('2026-05-02', { numbers: [1], status: 'accepted' }, { bank });
  applyDecisionsBatch('2026-05-02', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- Existing\n- Use API\n');

  put('me.md', '# Me\n- Existing\n- Use API\n- Use api\n');
  const undone = applyDecisionsBatch('2026-05-02', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(undone.ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- Existing\n- Use api\n');

  put('groups/alpha/guide.md', '# Alpha\n');
  put('groups/beta/guide.md', '# Beta\n');
  recordProposalsWithRefs('2026-05-03', [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- Shared rule' },
      { group: 'beta', target: 'groups/beta/guide.md', text: '- Shared rule' },
    ],
  }], { bank });
  applyDecisionsBatch('2026-05-03', { numbers: [1], status: 'accepted' }, { bank });
  put('groups/beta/guide.md', '# Beta\n- Shared rule, reworded\n');

  const res = applyDecisionsBatch('2026-05-03', { numbers: [1], status: 'waiting' }, { bank });
  assert.equal(res.ok, false);
  assert.match(res.results[0].message || '', /cannot revert/);
  assert.equal(res.results[0].status, 'accepted');
  assert.equal(readDayProposals('2026-05-03', { bank })[0].decision.status, 'accepted');
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n- Shared rule\n');
  assert.equal(readFileSync(join(bank, 'groups/beta/guide.md'), 'utf8'), '# Beta\n- Shared rule, reworded\n');
});

test('legacy edit undo restores written lines and fails atomically when a line was reworded', () => {
  const legacy = (day: string, targets: Array<Record<string, string>>) => {
    writeProposalDay(day, [{ op: 'edit', decision: { status: 'accepted' }, targets }]);
    return applyDecisionsBatch(day, { numbers: [1], status: 'rejected' }, { bank });
  };
  const same = { group: 'alpha', target: 'me.md', before: 'Old', text: 'New' };

  put('me.md', '# Me\nNew\n');
  assert.equal(legacy('2026-05-04', [same]).ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\nOld\n');

  put('me.md', '# Me\nNew\nNew\n');
  assert.equal(legacy('2026-05-05', [same, { ...same, group: 'beta' }]).ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\nOld\nOld\n');

  put('me.md', '# Me\nNew\n- New\n');
  assert.equal(legacy('2026-05-06', [same, { group: 'beta', target: 'me.md', before: '- Old', text: '- New' }]).ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\nOld\n- Old\n');

  put('me.md', '# Me\nNew\nReworded\n');
  const res = legacy('2026-05-13', [same, { ...same, group: 'beta' }]);
  assert.equal(res.ok, false);
  assert.match(res.results[0].message || '', /cannot revert/);
  assert.equal(res.results[0].status, 'accepted');
  assert.equal(readDayProposals('2026-05-13', { bank })[0].decision.status, 'accepted');
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\nNew\nReworded\n');
});

test('group-scoped case-distinct adds are written once with the first spelling and undo removes it', async () => {
  put('groups/alpha/guide.md', '# Alpha\n');
  recordProposalsWithRefs('2026-05-07', [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- Use API' },
      { group: 'beta', target: 'groups/alpha/guide.md', text: '- Use api' },
    ],
  }], { bank });
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-05-07' });
  assert.equal(day.lines[0].edits.length, 1);
  assert.equal(day.lines[0].edits[0].text, '- Use API');

  applyDecisionsBatch('2026-05-07', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n- Use API\n');

  const undone = applyDecisionsBatch('2026-05-07', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(undone.ok, true);
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n');
});

test('bullet and plain variants of one edit are one edit on the card and the writer', async () => {
  const day = '2026-05-22';
  const guide = 'groups/alpha/guide.md';
  const extra = 'groups/beta/guide.md';
  const start0 = { [guide]: '# Alpha\n- Old line\n', [extra]: '# Beta\n- Old line\n', 'me.md': '# Me\n- Old line\n' };
  for (const [path, content] of Object.entries(start0)) put(path, content);
  const variants = (op: string, target: string, group: string, [before, text]: string[], [before2, text2]: string[]) => [
    { op, group, target, before, text },
    { op, group: 'gamma', target, before: before2, text: text2 },
  ];
  recordProposalsWithRefs(day, [
    ...variants('edit', guide, 'alpha', ['- Old line', '- Use API'], ['Old line', 'Use api']),
    ...variants('edit', extra, 'beta', ['- Old line', '- Use API'], ['Old line', 'Use API']),
    ...variants('edit', 'me.md', 'alpha', ['- Old line', '- Use API'], ['Old line', 'Use api']),
  ], { bank });
  const f = start();
  const card = await f.handlers.learnDay({ day });
  assert.deepEqual(card.lines.map((l: LearnLine) => [l.targets.length, l.edits?.length]), [[2, 1], [2, 1], [2, 1]]);

  const read = () => Object.fromEntries(Object.keys(start0).map(path => [path, readFileSync(join(bank, path), 'utf8')]));
  const accepted = applyDecisionsBatch(day, { numbers: [1, 2, 3], status: 'accepted' }, { bank });
  assert.deepEqual(accepted.results.map((r: { message?: string }) => r.message), [undefined, undefined, undefined]);
  assert.deepEqual(read(), { [guide]: '# Alpha\n- Use API\n', [extra]: '# Beta\n- Use API\n', 'me.md': '# Me\n- Use API\n' });

  assert.equal(applyDecisionsBatch(day, { numbers: [1, 2, 3], status: 'rejected' }, { bank }).ok, true);
  assert.deepEqual(read(), start0);
});

test('legacy duplicate edit undo leaves git history unchanged when a written line was reworded', () => {
  initGit(bank);
  const same = { group: 'alpha', target: 'me.md', before: 'Old', text: 'New' };
  writeProposalDay('2026-05-08', [{ op: 'edit', decision: { status: 'accepted' }, targets: [same, { ...same, group: 'beta' }] }]);
  put('me.md', '# Me\nOld\nOld\n');
  commitAll(bank, 'baseline 2026-05-08');
  put('me.md', '# Me\nNew\nNew\n');
  commitAll(bank, 'bank: learn decision 2026-05-08#1\n\nBank-Learn: 2026-05-08#1');
  put('me.md', '# Me\nNew\nNew, reworded\n');
  const head = gitExec(bank, 'rev-parse', 'HEAD');
  for (const status of ['waiting', 'rejected']) {
    const res = applyDecisionsBatch('2026-05-08', { numbers: [1], status }, { bank });
    assert.equal(res.ok, false);
    assert.match(res.results[0].message || '', /cannot revert/);
    assert.equal(res.results[0].status, 'accepted');
    assert.equal(readDayProposals('2026-05-08', { bank })[0].decision.status, 'accepted');
    assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\nNew\nNew, reworded\n');
    assert.equal(gitExec(bank, 'rev-parse', 'HEAD'), head);
  }
});

test('legacy group-scoped edit and delete undo follow the written lines', () => {
  initGit(bank);
  put('groups/alpha/guide.md', '# Alpha\n- Old\n- Old\n');
  commitAll(bank, 'init');
  const same = { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' };
  writeProposalDay('2026-05-10', [{ op: 'edit', targets: [same, { ...same, group: 'beta' }] }]);
  const guide = () => readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8');

  applyDecisionsBatch('2026-05-10', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(guide(), '# Alpha\n- New\n- New\n');

  put('groups/alpha/guide.md', '# Alpha\n- New\n- Reworded\n');
  const partial = applyDecisionsBatch('2026-05-10', { numbers: [1], status: 'waiting' }, { bank });
  assert.equal(partial.ok, false);
  assert.match(partial.results[0].message || '', /cannot revert/);
  assert.equal(guide(), '# Alpha\n- New\n- Reworded\n');

  put('groups/alpha/guide.md', '# Alpha\n- New\n- New\n');
  assert.equal(applyDecisionsBatch('2026-05-10', { numbers: [1], status: 'waiting' }, { bank }).ok, true);
  assert.equal(guide(), '# Alpha\n- Old\n- Old\n');

  put('groups/alpha/guide.md', '# Alpha\n- Same\n- Same\n- Keep\n');
  const del = { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Same', text: '- Same' };
  writeProposalDay('2026-05-11', [{ op: 'delete', targets: [del, { ...del, group: 'beta' }] }]);
  applyDecisionsBatch('2026-05-11', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(guide(), '# Alpha\n- Keep\n');
});

test('learnDay shows proposals whose stored targets are not a list', async () => {
  writeProposalDay('2026-05-12', [{ targets: {} }, { targets: 'me.md' }, { targets: 5 }]);
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-05-12' });
  assert.deepEqual(day.lines.map((l: LearnLine) => [l.targets, l.edits]), [[[], []], [[], []], [[], []]]);
});

test('undo of a base-version accepted group-scoped case pair removes both written lines', () => {
  put('groups/alpha/guide.md', '# Alpha\n- Use API\n- Use api\n');
  writeProposalDay('2026-05-15', [{
    op: 'add',
    decision: { status: 'accepted' },
    writtenDeduped: true,
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- Use API' },
      { group: 'beta', target: 'groups/alpha/guide.md', text: '- Use api' },
    ],
  }]);
  const res = applyDecisionsBatch('2026-05-15', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n');
});

test('undo of a base-version accepted me-only case pair still removes the folded line', () => {
  put('me.md', '# Me\n## Newly learned\n- Use API\n');
  writeProposalDay('2026-05-16', [{
    op: 'add',
    decision: { status: 'accepted' },
    writtenDeduped: true,
    targets: [
      { group: 'alpha', target: 'me.md', text: '- Use API' },
      { group: 'beta', target: 'me.md', text: '- Use api' },
    ],
  }]);
  const res = applyDecisionsBatch('2026-05-16', { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n');
});

test('accepted card shows every line the recorded writer version wrote', async () => {
  const day = '2026-05-19';
  const guide = 'groups/alpha/guide.md';
  const pair = (op: string, target: string, first: string, second: string) => ({
    op,
    targets: [{ group: 'alpha', target, text: first }, { group: 'beta', target, text: second }],
  });
  recordProposalsWithRefs(day, [
    pair('add', guide, '- Use API', '- Use api'),
    pair('delete', guide, '- Drop API', '- Drop api'),
    pair('add', 'me.md', '- Use API', '- Use api'),
    pair('delete', 'me.md', '- Gone API', '- Gone api'),
  ], { bank });
  const stored = readDayProposals(day, { bank });
  const f = start();
  const shown = async () => (await f.handlers.learnDay({ day })).lines.map((l: LearnLine) => l.edits?.map(e => e.text));
  const acceptedAs = (flags: Record<string, boolean>) => writeProposalDay(day, stored.map(p => ({ ...p, ...flags, decision: { status: 'accepted' } })));
  const both = [['- Use API', '- Use api'], ['- Drop API', '- Drop api']];
  const gone = ['- Gone API', '- Gone api'];

  acceptedAs({ writtenDeduped: true });
  assert.deepEqual(await shown(), [...both, ['- Use API'], gone]);

  acceptedAs({});
  assert.deepEqual(await shown(), [...both, ['- Use API', '- Use api'], gone]);

  acceptedAs({ writtenDeduped: true, writtenCaseFold: true });
  assert.deepEqual(await shown(), [['- Use API'], ['- Drop API'], ['- Use API'], ['- Gone API']]);
});

test('undo of a base-version accepted me-only case delete pair restores both lines', () => {
  const day = '2026-05-21';
  recordProposalsWithRefs(day, [{
    op: 'delete',
    targets: [{ group: 'alpha', target: 'me.md', text: '- Gone API' }, { group: 'beta', target: 'me.md', text: '- Gone api' }],
  }], { bank });
  put('me.md', '# Me\n');
  writeProposalDay(day, readDayProposals(day, { bank }).map(p => ({ ...p, writtenDeduped: true, decision: { status: 'accepted' } })));

  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'rejected' }, { bank }).ok, true);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), '# Me\n- Gone API\n- Gone api\n');
});

test('accepted add from before deduped writes shows a dash-only duplicate once and undo removes it', async () => {
  const day = '2026-05-20';
  const guide = 'groups/alpha/guide.md';
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'alpha', target: guide, text: '- Use API' }, { group: 'beta', target: guide, text: 'Use API' }],
  }], { bank });
  put(guide, '# Alpha\n- Use API\n');
  writeProposalDay(day, readDayProposals(day, { bank }).map(p => ({ ...p, decision: { status: 'accepted' } })));
  const f = start();
  const card = await f.handlers.learnDay({ day });
  assert.deepEqual(card.lines[0].edits.map((e: any) => e.text), ['- Use API']);

  const undone = applyDecisionsBatch(day, { numbers: [1], status: 'rejected' }, { bank });
  assert.equal(undone.results[0].message, undefined);
  assert.equal(readFileSync(join(bank, guide), 'utf8'), '# Alpha\n');
});

test('undo of a duplicate edit changes nothing when the re-accept wrote nothing', () => {
  initGit(bank);
  put('me.md', '# Me\n');
  put('groups/alpha/guide.md', '# Alpha\n- Old\n- Old\n');
  commitAll(bank, 'init');
  const same = { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' };
  writeProposalDay('2026-05-14', [{ op: 'edit', targets: [same, { ...same, group: 'beta' }] }]);
  const decide = (status: string) => applyDecisionsBatch('2026-05-14', { numbers: [1], status }, { bank });
  decide('accepted');
  decide('waiting');
  put('groups/alpha/guide.md', '# Alpha\n- New\n- New\n');
  commitAll(bank, 'manual');
  decide('accepted');
  put('groups/alpha/guide.md', '# Alpha\n- New\n- Reworded\n');

  const res = decide('waiting');
  assert.equal(res.ok, true);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[0].status, 'waiting');
  assert.equal(readDayProposals('2026-05-14', { bank })[0].decision.status, 'waiting');
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n- New\n- Reworded\n');
});

test('undo of a written duplicate edit fails and changes nothing when one written line was reworded', () => {
  put('groups/alpha/guide.md', '# Alpha\n- Old\n- Old\n');
  recordProposalsWithRefs('2026-05-15', [{
    op: 'edit',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' },
      { group: 'beta', target: 'groups/alpha/guide.md', before: '- Old', text: '- New' },
    ],
  }], { bank });
  applyDecisionsBatch('2026-05-15', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n- New\n- New\n');
  put('groups/alpha/guide.md', '# Alpha\n- New\n- Reworded\n');

  const res = applyDecisionsBatch('2026-05-15', { numbers: [1], status: 'waiting' }, { bank });
  assert.equal(res.ok, false);
  assert.match(res.results[0].message || '', /cannot revert/);
  assert.equal(res.results[0].status, 'accepted');
  assert.equal(readDayProposals('2026-05-15', { bank })[0].decision.status, 'accepted');
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n- New\n- Reworded\n');
});

test('waiting and accepted section proposals expose their section on targets and edits', async () => {
  put('groups/alpha/guide.md', '# Alpha\n\n## Rules\n- One.\n');
  recordProposalsWithRefs('2026-05-31', [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    text: '- Two.',
    section: 'Rules',
  }], { bank });
  const f = start();
  const waiting = await f.handlers.learnDay({ day: '2026-05-31' });
  assert.equal(waiting.lines[0].targets[0].section, 'Rules');
  assert.equal(waiting.lines[0].edits[0].section, 'Rules');

  const res = applyDecisionsBatch('2026-05-31', { numbers: [1], status: 'accepted' }, { bank });
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), '# Alpha\n\n## Rules\n- One.\n- Two.\n');
  const accepted = await f.handlers.learnDay({ day: '2026-05-31' });
  assert.equal(accepted.lines[0].targets[0].section, 'Rules');
  assert.equal(accepted.lines[0].edits[0].section, 'Rules');
  assert.equal(readDayProposals('2026-05-31', { bank })[0].targets[0].section, 'Rules');
});

test('edit and delete proposals expose their section on targets and edits', async () => {
  put('groups/alpha/guide.md', '# Alpha\n\n## Rules\n- One.\n');
  recordProposalsWithRefs('2026-06-01', [
    { op: 'edit', group: 'alpha', target: 'groups/alpha/guide.md', before: '- One.', text: '- Uno.', section: 'Rules' },
    { op: 'delete', group: 'alpha', target: 'groups/alpha/guide.md', before: '- One.', text: '', section: 'Rules' },
  ], { bank });
  const f = start();
  const day = await f.handlers.learnDay({ day: '2026-06-01' });
  assert.equal(day.lines.length, 2);
  assert.equal(day.lines[0].targets[0].section, 'Rules');
  assert.equal(day.lines[0].edits[0].section, 'Rules');
  assert.equal(day.lines[1].targets[0].section, 'Rules');
  assert.equal(day.lines[1].edits[0].section, 'Rules');
});

test('learnDay maps the prior rejected rule and quote dates from referenced records', async () => {
  const day = '2027-01-02';
  const evA = storeEvidence(bank, 'claude:s1:e1', { msg: 'Quote dated', before: '', at: '2027-01-01T09:00:00.000Z' });
  recordProposalsWithRefs('2026-12-27', [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Old rule.',
    rule: 'Quy tắc cũ',
    ownerWords: '',
    agentReply: '',
  }], { bank });
  applyDecisionsBatch('2026-12-27', { numbers: [1], status: 'rejected', at: '2026-12-27T10:00:00.000Z' }, { bank });
  recordProposalsWithRefs(day, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- New rule.',
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: evA }],
    evidenceIds: ['dec:2026-12-27#1'],
    ownerWords: '',
    agentReply: '',
  }], { bank });
  const f = start();
  const res = await f.handlers.learnDay({ day });
  const line = res.lines[0];
  assert.equal(line.targets[0].ownerWords, 'Quote dated');
  assert.equal(line.sources?.[0].ownerWords, 'Quote dated');
  assert.equal(line.sources?.[0].at, '2027-01-01T09:00:00.000Z');
  assert.equal(line.priorDecision?.status, 'rejected');
  assert.equal(line.priorDecision?.day, '2026-12-27');
  assert.equal(line.priorDecision?.number, 1);
  assert.equal(line.priorDecision?.rule, 'Quy tắc cũ');
});
