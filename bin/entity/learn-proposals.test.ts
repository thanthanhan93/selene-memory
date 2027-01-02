import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.ts';
import { today } from '../infra/time.ts';
import {
  learnProposalsDir,
  proposalDayPath,
  learnIndexPath,
  recordProposalsWithRefs,
  resolveDecisionHistory,
  explainProposals,
  orderDayProposals,
  readDayProposals,
  readLearnIndex,
  listProposalDays,
  listProposalsByFile,
  hydrateProposal,
  resolvePriorDecision,
} from './learn-proposals.ts';
import { applyDecisionsBatch } from './learn-decisions.ts';
import { evRefFor, storeEvidence } from './owner-events.ts';

const DAY = today(new Date('2026-12-20T12:00:00.000Z'));
const AT = '2026-12-20T12:00:00.000Z';
const AT2 = '2026-12-20T13:00:00.000Z';

function makeBank() {
  const bank = join(tmp('learn-proposals-'), 'bank');
  mkdirSync(bank, { recursive: true });
  return bank;
}

function addDays(baseIso: string, offset: number): string {
  const d = new Date(baseIso);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

test('round-trip store, explain, decide, and read back unchanged', () => {
  const bank = makeBank();
  const recorded = recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Always run unit tests before commit.',
      ownerWords: 'run unit tests before commit',
      agentReply: 'Understood.',
    },
    {
      group: 'alpha',
      op: 'edit',
      target: 'groups/alpha/howto/ops.md',
      before: '- Check logs.',
      text: '- Check logs and metrics.',
      ownerWords: 'check metrics too',
      agentReply: 'Will do.',
    },
  ], { bank, now: AT }).proposals;

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].number, 1);
  assert.equal(recorded[0].title, null);
  assert.deepEqual(recorded[0].decision, { status: 'waiting', at: AT });
  assert.equal(recorded[1].number, 2);

  explainProposals(DAY, [
    {
      number: 1,
      title: 'Run tests first',
      situation: 'Agent committed without running tests.',
      rule: 'Chay unit test truoc khi commit.',
      reason: 'Avoid broken commits.',
      recommendation: 'accept',
    },
  ], { bank });

  applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 2);
  assert.equal(back[0].title, 'Run tests first');
  assert.equal(back[0].rule, 'Chay unit test truoc khi commit.');
  assert.deepEqual(back[0].decision, { status: 'accepted', at: AT2 });
  assert.equal(back[0].targets[0].ownerWords, 'run unit tests before commit');
  assert.equal(back[0].group, undefined);
  assert.equal(back[0].target, undefined);
  assert.equal(back[1].title, null);
  assert.deepEqual(back[1].decision, { status: 'waiting', at: AT });
});

test('state transitions and validation failures leave file untouched', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Rule A.',
      ownerWords: 'rule a',
      agentReply: '',
    },
  ], { bank, now: AT });

  applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');

  applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT2 }, { bank });
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');

  applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', reason: 'too broad', at: AT2 }, { bank });
  assert.deepEqual(readDayProposals(DAY, { bank })[0].decision, { status: 'rejected', at: AT2, reason: 'too broad' });

  applyDecisionsBatch(DAY, { numbers: [1], status: 'failed', reason: 'target changed', at: AT2 }, { bank });
  assert.deepEqual(readDayProposals(DAY, { bank })[0].decision, { status: 'failed', at: AT2, reason: 'target changed' });

  const before = readFileSync(proposalDayPath(DAY, bank), 'utf8');
  assert.throws(() => applyDecisionsBatch(DAY, { numbers: [1], status: 'bogus', at: AT2 }, { bank }), /invalid status/);
  const unknown = applyDecisionsBatch(DAY, { numbers: [99], status: 'accepted', at: AT2 }, { bank });
  assert.equal(unknown.ok, false);
  assert.match(unknown.results[0].message, /unknown proposal number/);
  assert.throws(() => explainProposals(DAY, [{ number: 1, title: 'x', situation: 'x', rule: 'x', reason: 'x', recommendation: 123 }], { bank }), /must be a string/);
  assert.equal(readFileSync(proposalDayPath(DAY, bank), 'utf8'), before);
});

test('leftover tmp files are ignored and failed write leaves original file intact', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Keep original.',
      ownerWords: 'keep original',
      agentReply: '',
    },
  ], { bank, now: AT });

  const dir = learnProposalsDir(bank);
  const file = proposalDayPath(DAY, bank);
  const original = readFileSync(file, 'utf8');
  writeFileSync(join(dir, '.tmp-99999-partial'), '{"broken');

  assert.equal(listProposalDays({ bank }).length, 1);
  assert.equal(readDayProposals(DAY, { bank }).length, 1);

  if (process.getuid?.() !== 0) {
    chmodSync(dir, 0o555);
    try {
      assert.throws(() => applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank }));
    } finally {
      chmodSync(dir, 0o755);
    }
    assert.equal(readFileSync(file, 'utf8'), original);
  }
});

test('dedup merges same-scope rules (me.md across groups, same group guide.md) and keeps distinct scopes separate', () => {
  const bank = makeBank();

  recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'me.md',
      before: '',
      text: 'Keep replies short.',
      ownerWords: 'keep replies short',
      agentReply: '',
    },
    {
      group: 'beta',
      op: 'add',
      target: 'me.md',
      before: '',
      text: '-  keep   replies short.',
      ownerWords: 'be brief',
      agentReply: '',
    },
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Run lint before push.',
      ownerWords: 'run lint',
      agentReply: '',
    },
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: 'run lint before push.',
      ownerWords: 'run lint again',
      agentReply: '',
      sources: [{ sourceId: 'claude:s2:e2', at: AT2 }],
    },
    {
      group: 'beta',
      op: 'add',
      target: 'groups/beta/guide.md',
      before: '',
      text: 'run lint before push.',
      ownerWords: 'lint before push',
      agentReply: '',
    },
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/howto/ops.md',
      before: '',
      text: 'run lint before push.',
      ownerWords: 'lint in ops',
      agentReply: '',
    },
    {
      group: 'alpha',
      op: 'add',
      target: 'me.md',
      before: '',
      text: 'run lint before push.',
      ownerWords: 'lint globally',
      agentReply: '',
    },
  ], { bank, now: AT });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 5);
  assert.equal(back[0].number, 1);
  assert.deepEqual(back[0].targets, [
    { group: 'alpha', target: 'me.md', before: '', text: 'Keep replies short.', ownerWords: 'keep replies short', agentReply: '' },
    { group: 'beta', target: 'me.md', before: '', text: '-  keep   replies short.', ownerWords: 'be brief', agentReply: '' },
  ]);
  assert.equal(back[1].number, 2);
  assert.deepEqual(back[1].targets.map((t: { target: string }) => t.target), ['groups/alpha/guide.md', 'groups/alpha/guide.md']);
  assert.equal(back[1].sources.length, 1);
  assert.equal(back[2].targets[0].target, 'groups/beta/guide.md');
  assert.equal(back[3].targets[0].target, 'groups/alpha/howto/ops.md');
  assert.equal(back[4].targets[0].target, 'me.md');

  const betaHits = listProposalsByFile('groups/beta/guide.md', { bank });
  assert.deepEqual(betaHits.map(p => p.number), [3]);
});

test('reconsideration flag persists and merge never overwrites proposed action or decided status', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Reconsidered rule.',
    ownerWords: 'reconsider',
    agentReply: '',
    title: 'Original title',
    situation: 'Original situation',
    rule: 'Original rule',
    reason: 'Original reason',
    recommendation: 'reject',
    answers: ['yes', 'no', 'yes', 'yes'],
    reconsideration: true,
    priorDecision: { status: 'rejected', at: '2026-12-10T00:00:00.000Z', source: 'cases.jsonl' },
  }], { bank, now: AT });

  recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Reconsidered rule.',
    ownerWords: 'second mention',
    agentReply: '',
    title: 'Overwrite title',
    situation: 'Overwrite situation',
    rule: 'Overwrite rule',
    reason: 'Overwrite reason',
    recommendation: 'accept',
    answers: ['yes', 'yes', 'yes', 'yes'],
    priorDecision: { status: 'accepted', at: AT2 },
    sources: [{ sourceId: 'claude:s9:e9', at: AT2 }],
  }], { bank, now: AT2 });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 1);
  assert.equal(back[0].reconsideration, true);
  assert.equal(back[0].title, 'Original title');
  assert.equal(back[0].situation, 'Original situation');
  assert.equal(back[0].rule, 'Original rule');
  assert.equal(back[0].reason, 'Original reason');
  assert.equal(back[0].recommendation, 'reject');
  assert.deepEqual(back[0].answers, ['yes', 'no', 'yes', 'yes']);
  assert.deepEqual(back[0].priorDecision, { status: 'rejected', at: '2026-12-10T00:00:00.000Z', source: 'cases.jsonl' });
  assert.equal(back[0].sources.length, 1);

  applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', reason: 'Keep rejected', at: AT2 }, { bank });
  recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Reconsidered rule.',
    ownerWords: 'stale write',
    agentReply: '',
  }], { bank, now: AT2 });
  const afterDecide = readDayProposals(DAY, { bank });
  assert.equal(afterDecide.length, 2);
  assert.deepEqual(afterDecide[0].decision, { status: 'rejected', at: AT2, reason: 'Keep rejected' });
  assert.equal(afterDecide[1].decision.status, 'waiting');
});

test('index rebuilds when missing, corrupt, or out of sync', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Rule one.',
      ownerWords: 'rule one',
      agentReply: '',
    },
  ], { bank, now: AT });

  const idxFile = learnIndexPath(bank);
  assert.equal(existsSync(idxFile), true);

  unlinkSync(idxFile);
  const rebuiltMissing = readLearnIndex({ bank });
  assert.equal(rebuiltMissing.days[DAY].count, 1);
  assert.equal(existsSync(idxFile), true);

  writeFileSync(idxFile, '{corrupt json');
  const rebuiltCorrupt = listProposalDays({ bank });
  assert.deepEqual(rebuiltCorrupt, [{ day: DAY, count: 1, waiting: 1 }]);

  writeFileSync(idxFile, JSON.stringify({ version: 1, days: {}, byFile: {} }));
  const rebuiltDrift = listProposalsByFile('groups/alpha/guide.md', { bank });
  assert.equal(rebuiltDrift.length, 1);
  assert.equal(rebuiltDrift[0].day, DAY);
});

test('learn index v4 tracks per-day accepted and rejected counts and rebuilds a v3 index', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- One.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Two.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Three.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Four.' },
  ], { bank, now: AT });
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1, 2], status: 'accepted', at: AT2 }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [3], status: 'rejected', at: AT2 }, { bank }).ok, true);

  const idx = readLearnIndex({ bank });
  assert.equal(idx.version, 4);
  assert.equal(idx.days[DAY].count, 4);
  assert.equal(idx.days[DAY].accepted, 2);
  assert.equal(idx.days[DAY].rejected, 1);
  assert.equal(idx.days[DAY].waiting, 1);
  const onDisk = JSON.parse(readFileSync(learnIndexPath(bank), 'utf8'));
  assert.equal(onDisk.version, 4);
  assert.equal(onDisk.days[DAY].accepted, 2);
  assert.equal(onDisk.days[DAY].rejected, 1);

  const oldIndex = { version: 3, days: { [DAY]: { count: 4, waiting: 1, failed: 0, size: 1, mtimeMs: 1 } }, byFile: {} };
  writeFileSync(learnIndexPath(bank), JSON.stringify(oldIndex));
  const rebuilt = readLearnIndex({ bank });
  assert.equal(rebuilt.version, 4);
  assert.equal(rebuilt.days[DAY].accepted, 2);
  assert.equal(rebuilt.days[DAY].rejected, 1);
  assert.equal(rebuilt.days[DAY].waiting, 1);
  assert.equal(JSON.parse(readFileSync(learnIndexPath(bank), 'utf8')).version, 4);
});

test('365 days: listProposalDays and listProposalsByFile read only indexed files', () => {
  const bank = makeBank();
  const dir = learnProposalsDir(bank);
  mkdirSync(dir, { recursive: true });
  const base = '2026-01-01T00:00:00.000Z';
  const hitDays = new Set(['2026-02-10', '2026-11-20']);
  let untouchedDay = '';

  for (let i = 0; i < 365; i++) {
    const day = addDays(base, i);
    if (!hitDays.has(day) && !untouchedDay) untouchedDay = day;
    const target = hitDays.has(day) ? 'groups/target/guide.md' : `groups/other/guide-${i}.md`;
    const line = JSON.stringify({
      day,
      number: 1,
      op: 'add',
      targets: [{
        group: hitDays.has(day) ? 'target' : 'other',
        target,
        before: '',
        text: `- Rule ${i}.`,
        ownerWords: `words ${i}`,
        agentReply: '',
      }],
      title: null,
      situation: null,
      rule: null,
      reason: null,
      recommendation: null,
      decision: { status: i % 2 === 0 ? 'waiting' : 'accepted', at: `${day}T12:00:00.000Z` },
    });
    writeFileSync(proposalDayPath(day, bank), line + '\n');
  }

  const untouchedPath = proposalDayPath(untouchedDay, bank);
  const stableDate = new Date('2026-06-01T00:00:00.000Z');
  utimesSync(untouchedPath, stableDate, stableDate);

  readLearnIndex({ bank });

  const origBuf = readFileSync(untouchedPath);
  writeFileSync(untouchedPath, '{'.repeat(origBuf.length));
  utimesSync(untouchedPath, stableDate, stableDate);

  const t0 = performance.now();
  const days = listProposalDays({ bank });
  const tDaysMs = performance.now() - t0;

  const t1 = performance.now();
  const hits = listProposalsByFile('groups/target/guide.md', { bank });
  const tByFileMs = performance.now() - t1;

  assert.equal(days.length, 365);
  assert.equal(days[0].day, '2026-12-31');
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map(h => h.day), ['2026-11-20', '2026-02-10']);
  console.log(`learn-proposals 365d timing: listDays=${tDaysMs.toFixed(2)}ms listByFile=${tByFileMs.toFixed(2)}ms`);
});

test('edit dedup key includes before', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Old A.', text: '- New rule.', ownerWords: 'w1', agentReply: '' },
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Old B.', text: '- New rule.', ownerWords: 'w2', agentReply: '' },
  ], { bank, now: AT });
  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 2);
  assert.equal(back[0].targets[0].before, '- Old A.');
  assert.equal(back[1].targets[0].before, '- Old B.');
});

test('merge happens only into a waiting line', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Check CI.', ownerWords: 'w1', agentReply: '' },
  ], { bank, now: AT });
  applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });

  recordProposalsWithRefs(DAY, [
    { group: 'beta', op: 'add', target: 'groups/beta/guide.md', before: '', text: '- Check CI.', ownerWords: 'w2', agentReply: '' },
  ], { bank, now: AT2 });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 2);
  assert.equal(back[0].decision.status, 'accepted');
  assert.equal(back[0].targets.length, 1);
  assert.equal(back[1].decision.status, 'waiting');
  assert.equal(back[1].targets[0].group, 'beta');
});

test('orderDayProposals groups unpinned by group, me.md last, and pins explained or decided lines', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Me rule.', ownerWords: 'w1', agentReply: '' },
    { group: 'beta', op: 'add', target: 'groups/beta/guide.md', before: '', text: '- Beta rule.', ownerWords: 'w2', agentReply: '' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Alpha rule.', ownerWords: 'w3', agentReply: '' },
  ], { bank, now: AT });

  explainProposals(DAY, [{
    number: 1, title: 'Pinned', situation: 's', rule: 'r', reason: 'why', recommendation: 'accept',
  }], { bank });
  applyDecisionsBatch(DAY, { numbers: [2], status: 'rejected', at: AT2 }, { bank });

  recordProposalsWithRefs(DAY, [
    { group: 'gamma', op: 'add', target: 'me.md', before: '', text: '- Gamma me.', ownerWords: 'w4', agentReply: '' },
    { group: 'zeta', op: 'add', target: 'groups/zeta/guide.md', before: '', text: '- Zeta rule.', ownerWords: 'w5', agentReply: '' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Alpha 2.', ownerWords: 'w6', agentReply: '' },
  ], { bank, now: AT2 });

  orderDayProposals(DAY, { bank });
  const back = readDayProposals(DAY, { bank });
  const pinnedBack = back.find(p => p.title === 'Pinned');
  assert.ok(pinnedBack);
  assert.equal(pinnedBack.number, 1);
  const rejectedBack = back.find(p => p.decision.status === 'rejected');
  assert.ok(rejectedBack);
  assert.equal(rejectedBack.number, 2);
  const unpinned = back.filter(p => p.number >= 3).sort((a, b) => a.number - b.number);
  assert.deepEqual(unpinned.map(p => [p.number, p.targets[0].group, p.targets[0].target]), [
    [3, 'alpha', 'groups/alpha/guide.md'],
    [4, 'alpha', 'groups/alpha/guide.md'],
    [5, 'zeta', 'groups/zeta/guide.md'],
    [6, 'gamma', 'me.md'],
  ]);
});

test('secrets are redacted in ownerWords/agentReply and skipped in text/before', () => {
  const bank = makeBank();
  const fakeKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const origErr = console.error;
  const errs: string[] = [];
  console.error = (...args) => errs.push(args.join(' '));
  try {
    recordProposalsWithRefs(DAY, [
      {
        group: 'alpha', op: 'add', target: 'groups/alpha/guide.md',
        before: '', text: `Use ${fakeKey}`, ownerWords: 'w1', agentReply: 'r1',
      },
      {
        group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md',
        before: `Old ${fakeKey}`, text: '- Clean rule.', ownerWords: 'w2', agentReply: 'r2',
      },
      {
        group: 'alpha', op: 'add', target: 'groups/alpha/guide.md',
        before: '', text: '- Safe rule.', ownerWords: `token ${fakeKey}`, agentReply: `saw ${fakeKey}`,
      },
    ], { bank, now: AT });
  } finally {
    console.error = origErr;
  }
  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 1);
  assert.equal(back[0].targets[0].text, '- Safe rule.');
  assert.equal(back[0].targets[0].ownerWords, 'token [redacted]');
  assert.equal(back[0].targets[0].agentReply, 'saw [redacted]');
  assert.equal(errs.length, 2);
  for (const line of errs) {
    assert.match(line, /aws key/);
    assert.equal(line.includes(fakeKey), false);
  }

  const bank2 = makeBank();
  console.error = () => {};
  try {
    recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: `Key ${fakeKey}`, ownerWords: 'w', agentReply: '' },
    ], { bank: bank2, now: AT });
  } finally {
    console.error = origErr;
  }
  assert.equal(existsSync(proposalDayPath(DAY, bank2)), false);
});

test('index rereads only day files whose size or mtimeMs changed', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- One.', ownerWords: 'w1', agentReply: '' },
  ], { bank, now: AT });
  assert.deepEqual(listProposalDays({ bank }), [{ day: DAY, count: 1, waiting: 1 }]);

  const file = proposalDayPath(DAY, bank);
  const rows = readDayProposals(DAY, { bank });
  rows[0].decision = { status: 'accepted', at: AT2 };
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

  assert.deepEqual(listProposalDays({ bank }), [{ day: DAY, count: 1, waiting: 0 }]);
});

test('a damaged day file is marked failed in the index and never blocks healthy days', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Healthy rule.', ownerWords: 'healthy', agentReply: '' },
  ], { bank, now: AT });
  const damagedDay = addDays(DAY, 1);
  const damagedFile = proposalDayPath(damagedDay, bank);
  writeFileSync(damagedFile, '{"day":"2026-12-21"}\nnot json\n');

  const idx = readLearnIndex({ bank });
  assert.equal(idx.days[DAY].count, 1);
  assert.equal(idx.days[DAY].error, undefined);
  assert.equal(idx.days[damagedDay].count, 0);
  assert.equal(idx.days[damagedDay].waiting, 0);
  assert.equal(idx.days[damagedDay].failed, 1);
  assert.match(String(idx.days[damagedDay].error), /invalid JSON/);
  assert.equal((idx.byFile['groups/alpha/guide.md'] || []).some(r => r.day === damagedDay), false);
  assert.deepEqual(listProposalsByFile('groups/alpha/guide.md', { bank }).map(p => p.day), [DAY]);

  const stored = JSON.parse(readFileSync(learnIndexPath(bank), 'utf8'));
  assert.equal(stored.days[damagedDay].size, statSync(damagedFile).size);
  assert.equal(stored.days[damagedDay].mtimeMs, statSync(damagedFile).mtimeMs);

  const again = readLearnIndex({ bank });
  assert.match(String(again.days[damagedDay].error), /invalid JSON/);

  writeFileSync(damagedFile, `${JSON.stringify({ day: damagedDay, number: 1, op: 'add', targets: [], decision: { status: 'waiting' } })}\n`);
  const recovered = readLearnIndex({ bank });
  assert.equal(recovered.days[damagedDay].error, undefined);
  assert.equal(recovered.days[damagedDay].count, 1);
  assert.equal(recovered.days[damagedDay].waiting, 1);
});

test('updateIndexForDay succeeds for a healthy day next to a damaged day, with or without the index file', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- One.', ownerWords: 'w1', agentReply: '' },
  ], { bank, now: AT });
  const damagedDay = addDays(DAY, 1);
  writeFileSync(proposalDayPath(damagedDay, bank), '{not json\n');

  readLearnIndex({ bank });
  const keptIdx = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });
  assert.equal(keptIdx.results[0].ok, true);
  assert.equal(readLearnIndex({ bank }).days[DAY].accepted, 1);
  assert.match(String(readLearnIndex({ bank }).days[damagedDay].error), /invalid JSON/);

  unlinkSync(learnIndexPath(bank));
  const rebuilt = applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', at: AT2 }, { bank });
  assert.equal(rebuilt.results[0].ok, true);
  const idx = readLearnIndex({ bank });
  assert.equal(idx.days[DAY].rejected, 1);
  assert.equal(idx.days[DAY].error, undefined);
  assert.match(String(idx.days[damagedDay].error), /invalid JSON/);
});

test('recordProposalsWithRefs persists explanations and merges sources idempotently on retry', () => {
  const bank = makeBank();
  const first = recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Check setting first.',
    ownerWords: 'Check setting before asking.',
    agentReply: 'Should I turn it on?',
    title: 'Kiểm tra cài đặt',
    situation: 'Agent hỏi khi chưa kiểm tra.',
    rule: 'Kiểm tra trước khi hỏi.',
    reason: 'Tránh hỏi thừa.',
    recommendation: 'accept',
    answers: ['yes', 'yes', 'yes', 'yes'],
    evidenceIds: ['ev:1111111111111111'],
    sources: [{ sourceId: 'claude:s1:m1', evidenceRef: 'ev:1111111111111111', ownerWords: 'Check setting before asking.', agentReply: 'Should I turn it on?', at: AT }],
    notChecked: [],
    guidePointer: '',
  }], { bank, now: AT });
  assert.deepEqual(first.created, [{ day: DAY, number: 1 }]);
  assert.deepEqual(first.updated, []);

  const retrySame = recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Check setting first.',
    ownerWords: 'Check setting before asking.',
    agentReply: 'Should I turn it on?',
    title: 'Kiểm tra cài đặt',
    situation: 'Agent hỏi khi chưa kiểm tra.',
    rule: 'Kiểm tra trước khi hỏi.',
    reason: 'Tránh hỏi thừa.',
    recommendation: 'accept',
    answers: ['yes', 'yes', 'yes', 'yes'],
    evidenceIds: ['ev:1111111111111111'],
    sources: [{ sourceId: 'claude:s1:m1', evidenceRef: 'ev:1111111111111111', ownerWords: 'Check setting before asking.', agentReply: 'Should I turn it on?', at: AT }],
  }], { bank, now: AT });
  assert.equal(retrySame.proposals.length, 1);
  assert.deepEqual(retrySame.created, []);
  assert.deepEqual(retrySame.updated, []);

  const merged = recordProposalsWithRefs(DAY, [{
    group: 'alpha',
    op: 'add',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Check setting first.',
    ownerWords: 'Always check setting first.',
    agentReply: '',
    evidenceIds: ['ev:2222222222222222'],
    sources: [{ sourceId: 'claude:s2:m2', evidenceRef: 'ev:2222222222222222', ownerWords: 'Always check setting first.', agentReply: '', at: AT2 }],
  }], { bank, now: AT2 });
  assert.equal(merged.proposals.length, 1);
  assert.deepEqual(merged.created, []);
  assert.deepEqual(merged.updated, [{ day: DAY, number: 1 }]);
  const p = merged.proposals[0];
  assert.equal(p.title, 'Kiểm tra cài đặt');
  assert.equal(p.recommendation, 'accept');
  assert.deepEqual(p.answers, ['yes', 'yes', 'yes', 'yes']);
  assert.deepEqual(p.evidenceIds, ['ev:1111111111111111', 'ev:2222222222222222']);
  assert.equal(p.sources.length, 2);
});

test('resolveDecisionHistory resolves explicit decisions and returns unknown when history is missing', () => {
  const proposals = [
    {
      day: '2026-12-10',
      number: 2,
      op: 'add',
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Run tests before push.' }],
      decision: { status: 'accepted', at: '2026-12-10T09:00:00.000Z' },
    },
    {
      day: '2026-12-15',
      number: 1,
      op: 'add',
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Skip lint.' }],
      decision: { status: 'rejected', at: '2026-12-15T10:00:00.000Z', reason: 'Owner wants lint.' },
    },
  ];

  const atIncidentAfter = resolveDecisionHistory(proposals, {
    target: 'groups/alpha/guide.md',
    text: '- Run tests before push.',
    incidentAt: '2026-12-12T00:00:00.000Z',
  });
  assert.deepEqual(atIncidentAfter, {
    ruleRevision: '2026-12-10#2',
    scope: 'group:alpha',
    effectiveAt: '2026-12-10T09:00:00.000Z',
    priorDecision: { day: '2026-12-10', number: 2, status: 'accepted', at: '2026-12-10T09:00:00.000Z' },
  });

  const beforeAccepted = resolveDecisionHistory(proposals, {
    target: 'groups/alpha/guide.md',
    text: '- Run tests before push.',
    incidentAt: '2026-12-09T00:00:00.000Z',
  });
  assert.deepEqual(beforeAccepted, {
    ruleRevision: 'unknown',
    scope: 'unknown',
    effectiveAt: 'unknown',
    priorDecision: null,
  });

  const rejected = resolveDecisionHistory(proposals, {
    target: 'groups/alpha/guide.md',
    text: '- Skip lint.',
    incidentAt: '2026-12-20T00:00:00.000Z',
  });
  assert.equal(rejected.ruleRevision, '2026-12-15#1');
  assert.ok(rejected.priorDecision);
  assert.equal(rejected.priorDecision.status, 'rejected');
  assert.equal(rejected.priorDecision.reason, 'Owner wants lint.');

  const missing = resolveDecisionHistory(proposals, {
    target: 'groups/alpha/guide.md',
    text: '- Rule never decided.',
  });
  assert.deepEqual(missing, {
    ruleRevision: 'unknown',
    scope: 'unknown',
    effectiveAt: 'unknown',
    priorDecision: null,
  });
});

test('cross-day waiting dedup merges sources into earlier day without creating duplicate', () => {
  const bank = makeBank();
  const day1 = addDays(AT, 0);
  const day2 = addDays(AT, 1);

  const r1 = recordProposalsWithRefs(day1, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Always run lint before push.',
    ownerWords: 'run lint',
    agentReply: '',
    evidenceIds: ['ev:0000000000000001'],
    sources: [{ sourceId: 'claude:s1:e1', ownerWords: 'run lint', agentReply: '' }],
  }], { bank, now: AT });
  assert.deepEqual(r1.created, [{ day: day1, number: 1 }]);

  const r2 = recordProposalsWithRefs(day2, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Always run lint before push.',
    ownerWords: 'run lint',
    agentReply: '',
    evidenceIds: ['ev:0000000000000001'],
    sources: [{ sourceId: 'claude:s1:e1', ownerWords: 'run lint', agentReply: '' }],
  }], { bank, now: AT2 });
  assert.deepEqual(r2.created, []);
  assert.deepEqual(r2.updated, []);
  assert.equal(existsSync(proposalDayPath(day2, bank)), false);

  const r3 = recordProposalsWithRefs(day2, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: 'always run lint before push.',
    ownerWords: 'run lint again',
    agentReply: '',
    evidenceIds: ['ev:0000000000000002'],
    sources: [{ sourceId: 'claude:s2:e2', ownerWords: 'run lint again', agentReply: '' }],
  }], { bank, now: AT2 });
  assert.deepEqual(r3.created, []);
  assert.deepEqual(r3.updated, [{ day: day1, number: 1 }]);
  assert.equal(existsSync(proposalDayPath(day2, bank)), false);

  const day1Rows = readDayProposals(day1, { bank });
  assert.equal(day1Rows.length, 1);
  assert.deepEqual(day1Rows[0].evidenceIds, ['ev:0000000000000001', 'ev:0000000000000002']);
  assert.equal(day1Rows[0].sources.length, 2);
});

test('secret-hit proposal is skipped on stderr while ownerWords/agentReply are redacted', () => {
  const bank = makeBank();
  const fakeToken = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  let res;
  try {
    res = recordProposalsWithRefs(DAY, [
      {
        op: 'add',
        group: 'alpha',
        target: 'groups/alpha/guide.md',
        before: '',
        text: `- Use token ${fakeToken}.`,
        ownerWords: 'use this key',
        agentReply: '',
      },
      {
        op: 'add',
        group: 'alpha',
        target: 'groups/alpha/guide.md',
        before: '',
        text: '- Never commit secrets.',
        ownerWords: `do not paste ${fakeToken}`,
        agentReply: `saw ${fakeToken}`,
      },
    ], { bank, now: AT });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.created.length, 1);
  assert.ok(errs.some(e => e.includes('secret pattern')));
  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets[0].ownerWords.includes(fakeToken), false);
  assert.equal(stored[0].targets[0].agentReply.includes(fakeToken), false);
});

test('hydrateProposal collects evidence quotes from both sources and proposal.evidenceIds', () => {
  const bank = makeBank();
  const ref1 = evRefFor('claude:s1:e1');
  const ref2 = evRefFor('claude:s2:e2');
  storeEvidence(bank, 'claude:s1:e1', { msg: 'quote from source', before: '', at: AT });
  storeEvidence(bank, 'claude:s2:e2', { msg: 'quote from evidenceIds', before: '', at: AT2 });

  const hydrated = hydrateProposal({
    op: 'add',
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Keep both quotes' }],
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: ref1 }],
    evidenceIds: [ref1, ref2],
  }, bank);

  assert.equal(hydrated.ownerWords, 'quote from source · quote from evidenceIds');
});

test('hydrateProposal dates source quotes by evidence ref and preserves CLI target hydration', () => {
  const bank = makeBank();
  const ref1 = evRefFor('claude:s1:e1');
  const ref2 = evRefFor('claude:s2:e2');
  const ref3 = evRefFor('claude:s3:e3');
  storeEvidence(bank, 'claude:s1:e1', { msg: 'first quote', before: '', at: AT });
  storeEvidence(bank, 'claude:s2:e2', { msg: 'second quote', before: '', at: AT2 });
  storeEvidence(bank, 'claude:s3:e3', { msg: 'third quote', before: '' });

  const hydrated = hydrateProposal({
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- A', ownerWords: '', agentReply: '' },
      { group: 'alpha', target: 'groups/alpha/howto/ops.md', text: '- B', ownerWords: '', agentReply: '' },
    ],
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: ref1 }, { sourceId: 'claude:s2:e2', evidenceRef: ref2 }],
    evidenceIds: [ref3],
  }, bank);

  assert.deepEqual(hydrated.targets.map((t: any) => [t.ownerWords, t.agentReply]), [['first quote', ''], ['second quote', '']]);
  assert.deepEqual(hydrated.sources.map((s: any) => [s.evidenceRef, s.ownerWords, s.at]), [
    [ref1, 'first quote', AT],
    [ref2, 'second quote', AT2],
    [ref3, 'third quote', undefined],
  ]);
  assert.equal(hydrated.ownerWords, 'first quote · second quote · third quote');

  const missing = hydrateProposal({
    op: 'add',
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- A', ownerWords: '', agentReply: '' }],
    evidenceIds: [ref3],
  }, bank);
  assert.equal(missing.ownerWords, 'third quote');
  assert.equal(missing.missingEvidence, undefined);
});

test('resolvePriorDecision returns matching rules, flags status mismatches, and reports missing or corrupt dec refs', () => {
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Old rule.',
    rule: 'Quy tắc cũ',
    ownerWords: '',
    agentReply: '',
  }], { bank, now: AT });
  applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', at: AT2 }, { bank });

  assert.deepEqual(resolvePriorDecision({ evidenceIds: [`dec:${DAY}#1`] }, { bank }), {
    day: DAY,
    number: 1,
    status: 'rejected',
    at: AT2,
    rule: 'Quy tắc cũ',
  });
  assert.deepEqual(resolvePriorDecision({ priorDecision: { day: DAY, number: 1, status: 'rejected' } }, { bank }), {
    day: DAY,
    number: 1,
    status: 'rejected',
    at: AT2,
    rule: 'Quy tắc cũ',
  });
  assert.deepEqual(resolvePriorDecision({ priorDecision: { day: DAY, number: 1, status: 'accepted' } }, { bank }), {
    day: DAY,
    number: 1,
    status: 'accepted',
    unavailable: true,
  });
  assert.deepEqual(resolvePriorDecision({ priorDecision: { day: '2026-12-01', number: 9, status: 'rejected' } }, { bank }), {
    day: '2026-12-01',
    number: 9,
    status: 'rejected',
    unavailable: true,
  });
  assert.deepEqual(resolvePriorDecision({ evidenceIds: [`dec:${DAY}#9`] }, { bank }), {
    day: DAY,
    number: 9,
    status: 'unknown',
    unavailable: true,
  });
  assert.deepEqual(resolvePriorDecision({ evidenceIds: ['dec:2026-12-01#1'] }, { bank }), {
    day: '2026-12-01',
    number: 1,
    status: 'unknown',
    unavailable: true,
  });

  const corruptDay = '2026-12-02';
  mkdirSync(join(bank, 'groups', 'learn'), { recursive: true });
  writeFileSync(proposalDayPath(corruptDay, bank), '{not json\n');
  assert.deepEqual(resolvePriorDecision({ evidenceIds: [`dec:${corruptDay}#1`] }, { bank }), {
    day: corruptDay,
    number: 1,
    status: 'unknown',
    unavailable: true,
  });
  assert.deepEqual(resolvePriorDecision({ priorDecision: { day: corruptDay, number: 1, status: 'rejected' } }, { bank }), {
    day: corruptDay,
    number: 1,
    status: 'rejected',
    unavailable: true,
  });

  applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT2 }, { bank });
  applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });
  assert.deepEqual(resolvePriorDecision({ evidenceIds: [`dec:${DAY}#1`] }, { bank }), {
    day: DAY,
    number: 1,
    status: 'accepted',
    at: AT2,
    rule: 'Quy tắc cũ',
  });
});

test('resolvePriorDecision reads a cases.jsonl rule by timestamp and target text and flags unresolved rows', () => {
  const bank = makeBank();
  const dir = join(bank, 'groups', 'alpha');
  mkdirSync(dir, { recursive: true });
  const at = '2026-12-22T10:00:00.000Z';
  const proposal = {
    priorDecision: { status: 'rejected', at, source: 'cases.jsonl' },
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md' }],
  };
  writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ rule: 'Bỏ qua lint.', date: at }) + '\n');
  assert.deepEqual(resolvePriorDecision(proposal, { bank }), {
    status: 'rejected',
    at,
    source: 'cases.jsonl',
    rule: 'Bỏ qua lint.',
  });
  writeFileSync(join(dir, 'cases.jsonl'), [
    JSON.stringify({ rule: 'Một.', date: at }),
    JSON.stringify({ rule: 'Hai.', date: at }),
  ].join('\n') + '\n');
  const ambiguous = resolvePriorDecision(proposal, { bank });
  assert.ok(ambiguous);
  assert.equal(ambiguous.unavailable, true);
  assert.equal(ambiguous.rule, undefined);
  const batchMatch = resolvePriorDecision({
    priorDecision: { status: 'rejected', at, source: 'cases.jsonl' },
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Hai.' }],
  }, { bank });
  assert.deepEqual(batchMatch, {
    status: 'rejected',
    at,
    source: 'cases.jsonl',
    rule: 'Hai.',
  });
  writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ rule: 'Khác ngày.', date: '2026-12-23T10:00:00.000Z' }) + '\n');
  const unmatched = resolvePriorDecision(proposal, { bank });
  assert.ok(unmatched);
  assert.equal(unmatched.unavailable, true);
});

test('transiently unreadable day recovers when permissions are restored without changing size or mtimeMs', () => {
  if (process.getuid?.() === 0) return;
  const bank = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Waiting rule.', ownerWords: 'waiting', agentReply: '' },
  ], { bank, now: AT });

  const file = proposalDayPath(DAY, bank);
  const idxFile = learnIndexPath(bank);
  const beforeStat = statSync(file);
  unlinkSync(idxFile);
  chmodSync(file, 0o000);
  try {
    const failedIdx = readLearnIndex({ bank });
    assert.equal(failedIdx.days[DAY].failed, 1);
    assert.match(String(failedIdx.days[DAY].error), /EACCES|permission denied/i);

    const failedMtime = statSync(idxFile).mtimeMs;
    const stillFailedIdx = readLearnIndex({ bank });
    assert.equal(stillFailedIdx.days[DAY].failed, 1);
    assert.equal(statSync(idxFile).mtimeMs, failedMtime);
  } finally {
    chmodSync(file, 0o644);
  }

  assert.equal(statSync(file).size, beforeStat.size);
  assert.equal(statSync(file).mtimeMs, beforeStat.mtimeMs);

  const recoveredIdx = readLearnIndex({ bank });
  assert.equal(recoveredIdx.days[DAY].error, undefined);
  assert.equal(recoveredIdx.days[DAY].count, 1);
  assert.equal(recoveredIdx.days[DAY].waiting, 1);
  assert.equal(recoveredIdx.days[DAY].failed, 0);
  assert.deepEqual(listProposalsByFile('groups/alpha/guide.md', { bank }).map(p => p.day), [DAY]);
});

test('section is preserved through normalization and separates waiting proposals with different sections', () => {
  const bank = makeBank();
  const first = recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule A.', section: 'Rules' },
  ], { bank, now: AT });
  assert.equal(first.proposals[0].targets[0].section, 'Rules');

  const second = recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule A.', section: 'Deploy' },
  ], { bank, now: AT });
  assert.equal(second.created.length, 1);

  const third = recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule A.', section: 'Rules' },
  ], { bank, now: AT });
  assert.equal(third.created.length, 0);

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map(p => p.targets[0].section), ['Rules', 'Deploy']);
});

test('two groups proposing the same global me.md add under different sections merge into one waiting proposal', () => {
  const bank = makeBank();
  const first = recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Deploy from main.', section: 'Rules' },
  ], { bank, now: AT });
  assert.equal(first.created.length, 1);

  const second = recordProposalsWithRefs(DAY, [
    { group: 'beta', op: 'add', target: 'me.md', before: '', text: '- Deploy from main.', section: 'Delivery' },
  ], { bank, now: AT });
  assert.equal(second.created.length, 0);

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets.length, 2);
  assert.deepEqual(stored[0].targets.map((t: { group: string; section: string }) => [t.group, t.section]), [['alpha', 'Rules'], ['beta', 'Delivery']]);
  assert.equal(stored[0].decision.status, 'waiting');
});

test('punctuation variants of one global me.md rule across groups merge into one waiting proposal', () => {
  const bank = makeBank();
  const first = recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Keep replies short.', section: 'Rules' },
  ], { bank, now: AT });
  assert.equal(first.created.length, 1);

  const second = recordProposalsWithRefs(DAY, [
    { group: 'beta', op: 'add', target: 'me.md', before: '', text: 'Keep replies short', section: 'Delivery' },
  ], { bank, now: AT });
  assert.equal(second.created.length, 0);

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].decision.status, 'waiting');
  assert.deepEqual(stored[0].targets.map((t: { group: string }) => t.group), ['alpha', 'beta']);
});

test('a proposal whose section contains a secret pattern is skipped and nothing is stored', () => {
  const bank = makeBank();
  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  const origErr = console.error;
  const errs: string[] = [];
  console.error = (...a) => { errs.push(a.join(' ')); };
  let res;
  try {
    res = recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Use the shared key.', section: `Keys ${fakeAws}` },
    ], { bank, now: AT });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.created.length, 0);
  assert.equal(existsSync(proposalDayPath(DAY, bank)), false);
  assert.ok(errs.some(e => e.includes('secret pattern')));
});

test('distinct commands, flags, paths, and operators stay separate proposals and in decision history', () => {
  const bank = makeBank();
  const pairs: Array<[string, string]> = [
    ['git push --force', 'git push force'],
    ['rm -rf /a', 'rm rf a'],
    ['npm run test:unit', 'npm run test unit'],
    ['a != b', 'a == b'],
    ['foo/bar', 'foo-bar'],
  ];
  for (const [a, b] of pairs) {
    recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: `- ${a}.` },
      { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: `- ${b}.` },
    ], { bank, now: AT });
  }
  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, pairs.length * 2);

  for (const [a, b] of pairs) {
    const proposals = [{
      day: DAY,
      number: 1,
      op: 'add',
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: `- ${a}.` }],
      decision: { status: 'accepted', at: AT },
    }];
    const hit = resolveDecisionHistory(proposals, { target: 'groups/alpha/guide.md', text: `- ${a}.`, incidentAt: AT2 });
    const miss = resolveDecisionHistory(proposals, { target: 'groups/alpha/guide.md', text: `- ${b}.`, incidentAt: AT2 });
    assert.equal(hit.ruleRevision, `${DAY}#1`, a);
    assert.equal(miss.ruleRevision, 'unknown', `${a} vs ${b}`);
  }
});
