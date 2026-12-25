import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import {
  proposalDayPath,
  readDayProposals,
  recordProposals,
} from './learn-proposals.mjs';
import { readCases } from './group-memory.mjs';
import {
  applyDecision,
  totalWaitingProposals,
  validateWriteTarget,
} from './learn-decisions.mjs';

const DAY = '2026-12-22';
const DAY2 = '2026-12-23';
const AT = '2026-12-22T09:00:00.000Z';

function makeBank(prefix = 'learn-decisions-') {
  const dir = tmp(prefix);
  const bank = join(dir, 'bank');
  mkdirSync(join(bank, 'groups', 'alpha', 'howto'), { recursive: true });
  mkdirSync(join(bank, 'groups', 'beta'), { recursive: true });
  return { dir, bank };
}

function writeRawProposal(day, record, bank) {
  const file = proposalDayPath(day, bank);
  mkdirSync(join(bank, 'groups', 'learn'), { recursive: true });
  const line = JSON.stringify(record) + '\n';
  writeFileSync(file, existsSync(file) ? readFileSync(file, 'utf8') + line : line);
}

test('add, edit, delete apply exact text and change nothing else', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Old rule.\n- Keep me.\n');

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Added rule.' },
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Old rule.', text: '- New rule.' },
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Keep me.', text: '- Keep me.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Old rule.\n- Keep me.\n- Added rule.\n');

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- New rule.\n- Keep me.\n- Added rule.\n');

  applyDecision(DAY, { numbers: [3], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- New rule.\n- Added rule.\n');
});

test('multi-target accept is all-or-nothing and returns proposal to waiting with reason on failure', () => {
  const { bank } = makeBank();
  const guideA = join(bank, 'groups', 'alpha', 'guide.md');
  const guideB = join(bank, 'groups', 'beta', 'guide.md');
  writeFileSync(guideA, '# Alpha\n- Shared old.\n');
  writeFileSync(guideB, '# Beta\n- Something else.\n');

  recordProposals(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Shared old.', text: '- Shared new.' },
    { group: 'beta', op: 'edit', target: 'groups/beta/guide.md', before: '- Shared old.', text: '- Shared new.' },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /changed since run/
  );
  assert.equal(readFileSync(guideA, 'utf8'), '# Alpha\n- Shared old.\n');
  assert.equal(readFileSync(guideB, 'utf8'), '# Beta\n- Something else.\n');

  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.match(p.decision.reason, /changed since run/);
});

test('accept and reject are idempotent', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Already there.\n');

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Already there.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Skip this.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Already there.\n');

  applyDecision(DAY, { numbers: [2], status: 'rejected', at: AT }, { bank });
  applyDecision(DAY, { numbers: [2], status: 'rejected', at: AT }, { bank });
  const cases = readCases('alpha', bank);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].status, 'dropped');
  assert.equal(cases[0].text, '- Skip this.');
});

test('reject writes dropped case and waiting reverts rejected case', () => {
  const { bank } = makeBank();
  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Use short sentences.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'rejected', reason: 'not needed', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 1);
  assert.equal(readCases('alpha', bank)[0].lesson, 'Use short sentences.');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 0);
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
});

test('waiting reverts accepted add, edit, delete and refuses when file changed', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Original.\n- Removed.\n');

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Added.' },
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Original.', text: '- Updated.' },
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Removed.', text: '- Removed.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  applyDecision(DAY, { numbers: [3], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Updated.\n- Added.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  applyDecision(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank });
  applyDecision(DAY, { numbers: [3], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Original.\n- Removed.\n');

  // Re-accept #1, mutate file externally, then verify revert fails and leaves decision accepted.
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  writeFileSync(guide, '# Alpha\n- Edited manually.\n');
  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }),
    /cannot revert/
  );
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Edited manually.\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');
});

test('validateWriteTarget rejects unsafe paths and symlinks', () => {
  const { dir, bank } = makeBank();
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.md'), 'secret');

  const badPaths = [
    '../escape.md',
    'groups/alpha/other.md',
    'groups/alpha/howto/../secret.md',
    'groups/learn/2026-01-01.jsonl',
  ];
  for (const p of badPaths) {
    assert.throws(() => validateWriteTarget(p, bank), /invalid write target/, p);
  }

  symlinkSync(join(outside, 'secret.md'), join(bank, 'me.md'));
  assert.throws(() => validateWriteTarget('me.md', bank), /symlink/);

  symlinkSync(join(outside, 'secret.md'), join(bank, 'groups', 'alpha', 'guide.md'));
  assert.throws(() => validateWriteTarget('groups/alpha/guide.md', bank), /symlink/);

  symlinkSync(outside, join(bank, 'groups', 'beta', 'howto'));
  assert.throws(() => validateWriteTarget('groups/beta/howto/notes.md', bank), /escaping bank root/);
});

test('secret guard refuses write without modifying target file', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: [{
      group: 'alpha',
      target: 'groups/alpha/guide.md',
      before: '',
      text: `- Use key ${fakeAws}.`,
      ownerWords: '',
      agentReply: '',
    }],
    title: null,
    situation: null,
    rule: null,
    reason: null,
    recommendation: null,
    decision: { status: 'waiting', at: AT },
  }, bank);

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /secret pattern.*aws key/
  );
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.doesNotMatch(p.decision.reason, new RegExp(fakeAws));
});

test('totalWaitingProposals sums waiting count across days', () => {
  const { bank } = makeBank();
  assert.equal(totalWaitingProposals({ bank }), 0);

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- One.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Two.' },
  ], { bank, now: AT });
  recordProposals(DAY2, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Three.' },
  ], { bank, now: AT });
  assert.equal(totalWaitingProposals({ bank }), 3);

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(totalWaitingProposals({ bank }), 2);
});
