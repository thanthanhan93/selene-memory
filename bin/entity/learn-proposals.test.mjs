import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import { today } from '../infra/time.mjs';
import {
  learnProposalsDir,
  proposalDayPath,
  learnIndexPath,
  ruleDedupKey,
  recordProposals,
  explainProposals,
  decideProposals,
  readDayProposals,
  readLearnIndex,
  rebuildLearnIndex,
  listProposalDays,
  listProposalsByFile,
} from './learn-proposals.mjs';

const DAY = today(new Date('2026-12-20T12:00:00.000Z'));
const AT = '2026-12-20T12:00:00.000Z';
const AT2 = '2026-12-20T13:00:00.000Z';

function makeBank() {
  const bank = join(tmp('learn-proposals-'), 'bank');
  mkdirSync(bank, { recursive: true });
  return bank;
}

function addDays(baseIso, offset) {
  const d = new Date(baseIso);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

test('round-trip store, explain, decide, and read back unchanged', () => {
  const bank = makeBank();
  const recorded = recordProposals(DAY, [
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
  ], { bank, now: AT });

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

  decideProposals(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 2);
  assert.equal(back[0].title, 'Run tests first');
  assert.equal(back[0].rule, 'Chay unit test truoc khi commit.');
  assert.deepEqual(back[0].decision, { status: 'accepted', at: AT2 });
  assert.equal(back[0].ownerWords, 'run unit tests before commit');
  assert.equal(back[1].title, null);
  assert.deepEqual(back[1].decision, { status: 'waiting', at: AT });
});

test('state transitions and validation failures leave file untouched', () => {
  const bank = makeBank();
  recordProposals(DAY, [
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

  decideProposals(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank });
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');

  decideProposals(DAY, { numbers: [1], status: 'waiting', at: AT2 }, { bank });
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');

  decideProposals(DAY, { numbers: [1], status: 'rejected', reason: 'too broad', at: AT2 }, { bank });
  assert.deepEqual(readDayProposals(DAY, { bank })[0].decision, { status: 'rejected', at: AT2, reason: 'too broad' });

  decideProposals(DAY, { numbers: [1], status: 'failed', reason: 'target changed', at: AT2 }, { bank });
  assert.deepEqual(readDayProposals(DAY, { bank })[0].decision, { status: 'failed', at: AT2, reason: 'target changed' });

  const before = readFileSync(proposalDayPath(DAY, bank), 'utf8');
  assert.throws(() => decideProposals(DAY, { numbers: [1], status: 'bogus', at: AT2 }, { bank }), /invalid status/);
  assert.throws(() => decideProposals(DAY, { numbers: [99], status: 'accepted', at: AT2 }, { bank }), /unknown proposal number/);
  assert.throws(() => explainProposals(DAY, [{ number: 1, title: 'x', situation: 'x', rule: 'x', reason: 'x', recommendation: 123 }], { bank }), /must be a string/);
  assert.equal(readFileSync(proposalDayPath(DAY, bank), 'utf8'), before);
});

test('leftover tmp files are ignored and failed write leaves original file intact', () => {
  const bank = makeBank();
  recordProposals(DAY, [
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
      assert.throws(() => decideProposals(DAY, { numbers: [1], status: 'accepted', at: AT2 }, { bank }));
    } finally {
      chmodSync(dir, 0o755);
    }
    assert.equal(readFileSync(file, 'utf8'), original);
  }
});

test('dedup merges two groups proposing the same rule for me.md and guide.md', () => {
  const bank = makeBank();
  assert.equal(ruleDedupKey('add', '-  Keep   replies short'), ruleDedupKey('add', 'keep replies short'));

  recordProposals(DAY, [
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
      op: 'delete',
      target: 'groups/alpha/guide.md',
      before: '- Obsolete line.',
      text: '',
      ownerWords: 'drop obsolete',
      agentReply: '',
    },
    {
      group: 'beta',
      op: 'delete',
      target: 'groups/beta/guide.md',
      before: 'obsolete line.',
      text: '',
      ownerWords: 'drop obsolete',
      agentReply: '',
    },
  ], { bank, now: AT });

  const back = readDayProposals(DAY, { bank });
  assert.equal(back.length, 3);
  assert.equal(back[0].number, 1);
  assert.deepEqual(back[0].groups, ['alpha', 'beta']);
  assert.equal(back[0].targets, undefined);
  assert.equal(back[1].number, 2);
  assert.deepEqual(back[1].groups, ['alpha', 'beta']);
  assert.deepEqual(back[1].targets, ['groups/alpha/guide.md', 'groups/beta/guide.md']);
  assert.equal(back[2].number, 3);
  assert.deepEqual(back[2].groups, ['alpha', 'beta']);
  assert.deepEqual(back[2].targets, ['groups/alpha/guide.md', 'groups/beta/guide.md']);

  const betaHits = listProposalsByFile('groups/beta/guide.md', { bank });
  assert.deepEqual(betaHits.map(p => p.number), [2, 3]);
});

test('index rebuilds when missing, corrupt, or out of sync', () => {
  const bank = makeBank();
  recordProposals(DAY, [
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
      group: hitDays.has(day) ? 'target' : 'other',
      op: 'add',
      target,
      before: '',
      text: `- Rule ${i}.`,
      ownerWords: `words ${i}`,
      agentReply: '',
      title: null,
      situation: null,
      rule: null,
      reason: null,
      recommendation: null,
      decision: { status: i % 2 === 0 ? 'waiting' : 'accepted', at: `${day}T12:00:00.000Z` },
    });
    writeFileSync(proposalDayPath(day, bank), line + '\n');
  }

  rebuildLearnIndex({ bank });

  // Corrupt an unrelated day file after indexing; neither listDays nor listByFile should read it.
  writeFileSync(proposalDayPath(untouchedDay, bank), '{not json\n');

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
