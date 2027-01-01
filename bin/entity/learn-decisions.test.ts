import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmp, g, SCRIPT, waitUntil } from '../testkit.ts';
import { spawnProc } from '../testkit/proc.ts';
import {
  proposalDayPath,
  readDayProposals,
  recordProposalsWithRefs,
} from './learn-proposals.ts';
import { readCases, withGroupWriteLock } from './group-memory.ts';
import { acquireBankSyncLock, releaseBankSyncLock } from './bank-git.ts';
import {
  applyDecisionsBatch,
  totalWaitingProposals,
  validateWriteTarget,
} from './learn-decisions.ts';

function applyDecision(day: string, opts: { numbers: number[]; status: string; reason?: string; at?: string }, ctx: { bank?: string; onlyIfWaiting?: boolean } = {}) {
  const batch = applyDecisionsBatch(day, opts, ctx);
  const failed = batch.results.find((r: { number: number; ok: boolean; status: string; message?: string; stale?: boolean }) => !r.ok);
  if (failed) throw new Error(failed.message || `proposal #${failed.number} failed`);
  return batch.proposals;
}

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

function makeGitBank(prefix = 'learn-decisions-git-') {
  const out = makeBank(prefix);
  g(out.bank, 'init', '-q', '-b', 'main');
  g(out.bank, 'config', 'user.name', 'bank');
  g(out.bank, 'config', 'user.email', 'bank@example.com');
  return out;
}

function commitBaseline(bank: string, message = 'baseline') {
  g(bank, 'add', '-A');
  g(bank, 'commit', '-q', '-m', message);
}

const commitShas = (bank: string) => g(bank, 'log', '--reverse', '--format=%H').split(/\r?\n/).filter(Boolean);
const messageOf = (bank: string, sha: string) => g(bank, 'log', '-1', '--format=%B', sha).trim();
const filesOf = (bank: string, sha: string) => g(bank, 'show', '--name-only', '--format=', sha).split(/\r?\n/).filter(Boolean).sort();

function writeRawProposal(day: string, record: Record<string, unknown>, bank: string) {
  const file = proposalDayPath(day, bank);
  mkdirSync(join(bank, 'groups', 'learn'), { recursive: true });
  const line = JSON.stringify(record) + '\n';
  writeFileSync(file, existsSync(file) ? readFileSync(file, 'utf8') + line : line);
}

test('add, edit, delete apply exact text and change nothing else', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Old rule.\n- Keep me.\n');

  recordProposalsWithRefs(DAY, [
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

  recordProposalsWithRefs(DAY, [
    {
      op: 'edit',
      targets: [
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Shared old.', text: '- Shared new.' },
        { group: 'beta', target: 'groups/beta/guide.md', before: '- Shared old.', text: '- Shared new.' },
      ],
    },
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

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Already there.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Skip this.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Already there.\n');

  applyDecision(DAY, { numbers: [2], status: 'rejected', at: AT }, { bank });
  applyDecision(DAY, { numbers: [2], status: 'rejected', at: AT }, { bank });
  const cases = readCases('alpha', bank);
  assert.deepEqual(cases, [{ rule: 'Skip this.', date: AT }]);
  const rawCases = readFileSync(join(bank, 'groups', 'alpha', 'cases.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(rawCases.trim()), { rule: 'Skip this.', date: AT });
  assert.deepEqual(Object.keys(JSON.parse(rawCases.trim())).sort(), ['date', 'rule']);
});

test('reject writes dropped case and waiting reverts rejected case', () => {
  const { bank } = makeBank();
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Use short sentences.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'rejected', reason: 'not needed', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 1);
  assert.equal(readCases('alpha', bank)[0].rule, 'Use short sentences.');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 0);
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
});

test('waiting reverts accepted add, edit, delete and refuses when file changed', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Original.\n- Removed.\n');

  recordProposalsWithRefs(DAY, [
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

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- One.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Two.' },
  ], { bank, now: AT });
  recordProposalsWithRefs(DAY2, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Three.' },
  ], { bank, now: AT });
  assert.equal(totalWaitingProposals({ bank }), 3);

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(totalWaitingProposals({ bank }), 2);
});

test('me.md accept places rule outside area sections without creating Newly learned and revert removes it', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Core\n- Keep it simple.\n');

  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: 'First learned rule.' },
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Second learned rule.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- First learned rule.\n\n## Core\n- Keep it simple.\n');

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- First learned rule.\n- Second learned rule.\n\n## Core\n- Keep it simple.\n');
  assert.equal(readFileSync(me, 'utf8').includes('Newly learned'), false);

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Second learned rule.\n\n## Core\n- Keep it simple.\n');

  applyDecision(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Core\n- Keep it simple.\n');
});

test('old waiting proposal without a section lands before the first area section and never under it', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# How I work\n\n## Replies\n- Reply rule.\n\n## Decisions\n- Decision rule.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Legacy rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(
    readFileSync(me, 'utf8'),
    '# How I work\n- Legacy rule.\n\n## Replies\n- Reply rule.\n\n## Decisions\n- Decision rule.\n'
  );
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# How I work\n\n## Replies\n- Reply rule.\n\n## Decisions\n- Decision rule.\n');

  const flat = join(bank, 'me.md');
  writeFileSync(flat, '# Me\n- Existing.\n');
  recordProposalsWithRefs(DAY2, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Appended rule.' },
  ], { bank, now: AT });
  applyDecision(DAY2, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(flat, 'utf8'), '# Me\n- Existing.\n- Appended rule.\n');
});

test('section add places the rule in an existing heading, keeps pre-existing headings, and cleans a created heading on take back', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n\n## Rules\n- One.\n\n## Other\n- Last.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Two.', section: 'rules' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Deploy check.', section: 'Deploy' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n- Two.\n\n## Other\n- Last.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n\n## Other\n- Last.\n');

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n\n## Other\n- Last.\n\n## Deploy\n- Deploy check.\n');
  applyDecision(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n\n## Other\n- Last.\n');

  writeFileSync(guide, '# Alpha\n\n## Rules\n\n## Other\n- Last.\n');
  recordProposalsWithRefs(DAY2, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Three.', section: 'Rules' },
  ], { bank, now: AT });
  applyDecision(DAY2, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- Three.\n\n## Other\n- Last.\n');
  applyDecision(DAY2, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n\n## Other\n- Last.\n');
});

test('section add appends to the named section own body before nested child headings', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n\n## Work\n- One.\n\n### Deploy\n- Run deploy.\n\n## Other\n- Last.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- New work rule.', section: 'Work' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(
    readFileSync(guide, 'utf8'),
    '# Alpha\n\n## Work\n- One.\n- New work rule.\n\n### Deploy\n- Run deploy.\n\n## Other\n- Last.\n'
  );
});

test('new page guide line lands at the end of the Topic pages section own body before nested child headings', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  const pointer = '- When deploying, read `deploy-check.md` first.';
  const topicPages = '## Topic pages in `~/bank/groups/alpha/howto/`';
  writeFileSync(guide, `# Alpha\n\n${topicPages}\n- When reviewing, read \`review.md\` first.\n\n### Detail\n- Sub note.\n\n## Rules\n- Rule one.\n`);
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
    ],
    guidePointer: pointer,
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(
    readFileSync(guide, 'utf8'),
    `# Alpha\n\n${topicPages}\n- When reviewing, read \`review.md\` first.\n- When deploying, read \`deploy-check.md\` first.\n\n### Detail\n- Sub note.\n\n## Rules\n- Rule one.\n`
  );
  assert.equal(readFileSync(howto, 'utf8'), '- Verify staging health before prod.\n');
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(
    readFileSync(guide, 'utf8'),
    `# Alpha\n\n${topicPages}\n- When reviewing, read \`review.md\` first.\n\n### Detail\n- Sub note.\n\n## Rules\n- Rule one.\n`
  );
  assert.equal(existsSync(howto), false);
});

test('two groups proposing the same global me.md rule under different sections write it once and take back cleanly', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Rules\n- Keep replies short.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Deploy from main.', section: 'Rules' },
    { group: 'beta', op: 'add', target: 'me.md', before: '', text: '- Deploy from main.', section: 'Delivery' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- Keep replies short.\n- Deploy from main.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- Keep replies short.\n');
});

test('guide add take back keeps an unrelated empty Newly learned heading and CRLF line endings', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\r\n\r\n## Newly learned\r\n\r\n## Rules\r\n- One.\r\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Two.', section: 'Rules' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\r\n\r\n## Newly learned\r\n\r\n## Rules\r\n- One.\r\n- Two.\r\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\r\n\r\n## Newly learned\r\n\r\n## Rules\r\n- One.\r\n');
});

test('accepting a proposal whose section contains a secret pattern refuses to write', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n\n## Rules\n- One.\n');
  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Safe rule.', section: `Keys ${fakeAws}` }],
    decision: { status: 'waiting', at: AT },
  }, bank);

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /secret pattern.*aws key/
  );
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n');
});

test('accepting a proposal whose section contains a secret pattern is refused even when no rule line would be written', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Rules\n- Keep replies short.\n');
  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: [{ group: 'me', target: 'me.md', before: '', text: '- Keep replies short.', section: `Keys ${fakeAws}` }],
    decision: { status: 'waiting', at: AT },
  }, bank);

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /secret pattern.*aws key/
  );
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- Keep replies short.\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('status waiting returns a rejected proposal to waiting and removes its dropped case', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule waiting.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 1);

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 0);
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
});

test('new topic page accepts with its section and the guide line opens a Topic pages section, restored on take back', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  const pointer = '- When deploying, read `deploy-check.md` first.';
  const before = '# Alpha\n\n- When reviewing, read `review.md` first.\n\n## Rules\n- Rule one.\n';
  writeFileSync(guide, before);
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.', section: 'Checks' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
    ],
    guidePointer: pointer,
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(howto, 'utf8'), '## Checks\n- Verify staging health before prod.\n');
  assert.equal(
    readFileSync(guide, 'utf8'),
    '# Alpha\n\n- When reviewing, read `review.md` first.\n\n## Topic pages in `~/bank/groups/alpha/howto/`\n- When deploying, read `deploy-check.md` first.\n\n## Rules\n- Rule one.\n'
  );

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(existsSync(howto), false);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('a guide without a Topic pages section gets that heading first holding the guide line, restored on take back', () => {
  const heading = 'Topic pages in `~/bank/groups/alpha/howto/`';
  const pointer = '- When deploying, read `deploy-check.md` first.';
  const existing = '## Topic pages in `~/bank/groups/alpha/howto/`\n- When reviewing, read `review.md` first.\n';
  const specs = [
    { guide: '', want: `## ${heading}\n${pointer}\n` },
    { guide: '# Alpha\n', want: `# Alpha\n\n## ${heading}\n${pointer}\n` },
    { guide: '# Alpha', want: `# Alpha\n\n## ${heading}\n${pointer}` },
    { guide: '## Rules\n- Rule one.\n', want: `## ${heading}\n${pointer}\n\n## Rules\n- Rule one.\n` },
    { guide: '## Rules\r\n- Rule one.\r\n', want: `## ${heading}\r\n${pointer}\r\n\r\n## Rules\r\n- Rule one.\r\n` },
    { guide: '# G\n## Rules\n- Rule\n', want: `# G\n\n## ${heading}\n${pointer}\n\n## Rules\n- Rule\n` },
    { guide: '# G\n\n\n## Rules\n- Rule\n', want: `# G\n\n\n## ${heading}\n${pointer}\n\n## Rules\n- Rule\n` },
    { guide: '\n\n## Rules\n- Rule\n', want: `\n\n## ${heading}\n${pointer}\n\n## Rules\n- Rule\n` },
    { guide: '# G\n\n', want: `# G\n\n## ${heading}\n${pointer}\n` },
    { guide: '# G\n\n\n', want: `# G\n\n\n## ${heading}\n${pointer}\n` },
    { guide: `${existing}\n## Rules\n- Rule one.\n`, want: `${existing}${pointer}\n\n## Rules\n- Rule one.\n` },
    {
      guide: '## Rules\n- Rule one.\n\n### Topic pages in `~/bank/groups/alpha/howto/`\n- When reviewing, read `review.md` first.\n',
      want: '## Rules\n- Rule one.\n\n### Topic pages in `~/bank/groups/alpha/howto/`\n- When reviewing, read `review.md` first.\n- When deploying, read `deploy-check.md` first.\n',
    },
  ];
  for (const spec of specs) {
    const { bank } = makeBank();
    const guide = join(bank, 'groups', 'alpha', 'guide.md');
    const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
    writeFileSync(guide, spec.guide);
    recordProposalsWithRefs(DAY, [{
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
      ],
      guidePointer: pointer,
    }], { bank, now: AT });

    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true, spec.guide);
    assert.equal(readFileSync(guide, 'utf8'), spec.want, spec.guide);
    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true, spec.guide);
    assert.equal(readFileSync(guide, 'utf8'), spec.guide, spec.guide);
    assert.equal(existsSync(howto), false, spec.guide);
  }
});

test('old accepted me.md proposal under Newly learned removes the line and empty heading on take back', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Newly learned\n- Old learned.\n');
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: [{ group: 'me', target: 'me.md', before: '', text: '- Old learned.' }],
    decision: { status: 'accepted', at: AT },
  }, bank);
  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n');
});

test('old accepted record with written edits and a preamble guide pointer reverts without section metadata', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  const pointer = '- When deploying, read ~/bank/groups/alpha/howto/deploy-check.md first.';
  writeFileSync(guide, `# Alpha\n${pointer}\n\n## Rules\n- Rule one.\n`);
  writeFileSync(howto, '- Verify staging health before prod.\n');
  const entries = [
    { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
    { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
  ];
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: entries,
    writtenEntries: entries,
    writtenEdits: [{ written: true }, { written: true }],
    writtenDeduped: true,
    writtenCaseFold: true,
    guidePointer: pointer,
    decision: { status: 'accepted', at: AT },
  }, bank);
  const res = applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(res[0].decision.status, 'rejected');
  assert.equal(readFileSync(howto, 'utf8'), '');
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- Rule one.\n');
});

test('old accepted record with written edits and a guide pointer under Topic pages reverts without section metadata', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  const pointer = '- When deploying, read ~/bank/groups/alpha/howto/deploy-check.md first.';
  writeFileSync(guide, `## Topic pages in \`~/bank/groups/alpha/howto/\`\n- When reviewing, read \`review.md\` first.\n${pointer}\n\n## Rules\n- Rule one.\n`);
  writeFileSync(howto, '- Verify staging health before prod.\n');
  const entries = [
    { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
    { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
  ];
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    targets: entries,
    writtenEntries: entries,
    writtenEdits: [{ written: true }, { written: true }],
    writtenDeduped: true,
    writtenCaseFold: true,
    guidePointer: pointer,
    decision: { status: 'accepted', at: AT },
  }, bank);
  const res = applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(res[0].decision.status, 'rejected');
  assert.equal(readFileSync(howto, 'utf8'), '');
  assert.equal(readFileSync(guide, 'utf8'), '## Topic pages in `~/bank/groups/alpha/howto/`\n- When reviewing, read `review.md` first.\n\n## Rules\n- Rule one.\n');
});

test('accepted<->rejected transitions undo prior side effects and onlyIfWaiting blocks stale clicks', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule toggle.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Rule toggle.\n');
  assert.equal(readCases('alpha', bank).length, 0);

  const stale = applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank, onlyIfWaiting: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.results[0].stale, true);
  assert.equal(stale.results[0].status, 'accepted');
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Rule toggle.\n');
  assert.equal(readCases('alpha', bank).length, 0);

  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  assert.equal(readCases('alpha', bank).length, 1);
  assert.equal(readCases('alpha', bank)[0].rule, 'Rule toggle.');

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Rule toggle.\n');
  assert.equal(readCases('alpha', bank).length, 0);
});

test('rejecting a proposed delete records nothing in cases.jsonl', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Keep this rule.\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Keep this rule.', text: '- Keep this rule.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Keep this rule.\n');
  assert.equal(readCases('alpha', bank).length, 0);
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'rejected');
});

test('applyDecisionsBatch processes remaining numbers when one fails', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- First ok.' },
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Missing line.', text: '- Fail.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Third ok.' },
  ], { bank, now: AT });

  const batch = applyDecisionsBatch(DAY, { numbers: [1, 2, 3], status: 'accepted', at: AT }, { bank });
  assert.equal(batch.ok, false);
  assert.equal(batch.results.length, 3);
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[1].ok, false);
  assert.equal(batch.results[2].ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- First ok.\n- Third ok.\n');

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored[0].decision.status, 'accepted');
  assert.equal(stored[1].decision.status, 'waiting');
  assert.match(stored[1].decision.reason, /line not found/i);
  assert.equal(stored[2].decision.status, 'accepted');
});

function runWorkerScript(code: string, env: Record<string, string> = {}) {
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', exitCode => resolve({ exitCode, stdout, stderr }));
  });
}

test('applyDecisionsBatch acquires group lock before proposals lock and does not deadlock with learn commit', async () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Concurrent decision.' },
  ], { bank, now: AT });

  const gmUrl = new URL('./group-memory.ts', import.meta.url).href;
  const lpUrl = new URL('./learn-proposals.ts', import.meta.url).href;
  const ldUrl = new URL('./learn-decisions.ts', import.meta.url).href;

  const learnProc = runWorkerScript(`
    import { withGroupWriteLock } from ${JSON.stringify(gmUrl)};
    import { recordProposalsWithRefs } from ${JSON.stringify(lpUrl)};
    const bank = ${JSON.stringify(bank)};
    const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    withGroupWriteLock('alpha', bank, () => {
      console.log('group_locked');
      sleep(250);
      recordProposalsWithRefs(${JSON.stringify(DAY)}, [
        { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Concurrent proposal.' },
      ], { bank, now: ${JSON.stringify(AT)} });
    });
  `);

  await new Promise(r => setTimeout(r, 80));

  const decideProc = runWorkerScript(`
    import { applyDecisionsBatch } from ${JSON.stringify(ldUrl)};
    const res = applyDecisionsBatch(${JSON.stringify(DAY)}, { numbers: [1], status: 'accepted', at: ${JSON.stringify(AT)} }, { bank: ${JSON.stringify(bank)} });
    if (!res.ok) throw new Error(JSON.stringify(res.results));
  `);

  const [learnRes, decideRes] = await Promise.all([learnProc, decideProc]);
  assert.equal(learnRes.exitCode, 0, learnRes.stderr);
  assert.equal(decideRes.exitCode, 0, decideRes.stderr);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Concurrent decision.\n');
  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 2);
  assert.equal(stored[0].decision.status, 'accepted');
  assert.equal(stored[1].decision.status, 'waiting');
});

test('applyDecisionsBatch acquires group write lock and does not overwrite while lock is held', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Locked write.' },
  ], { bank, now: AT });

  const prevInboxWait = process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS;
  const prevLockWait = process.env.BANK_LOCK_WAIT_MS;
  process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS = '100';
  process.env.BANK_LOCK_WAIT_MS = '100';
  try {
    withGroupWriteLock('alpha', bank, () => {
      assert.throws(
        () => applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
        /group write alpha|lock held/i
      );
      assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
      assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
    });
  } finally {
    if (prevInboxWait === undefined) delete process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS;
    else process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS = prevInboxWait;
    if (prevLockWait === undefined) delete process.env.BANK_LOCK_WAIT_MS;
    else process.env.BANK_LOCK_WAIT_MS = prevLockWait;
  }
});

test('paired new howto page and guide pointer share one proposal and apply or revert together', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  writeFileSync(guide, '# Alpha\n');

  const pointer = '- When deploying, read `deploy-check.md` first.';
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
    ],
    guidePointer: pointer,
  }], { bank, now: AT });

  assert.equal(existsSync(howto), false);
  const acceptRes = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(acceptRes.ok, true);
  assert.equal(readFileSync(howto, 'utf8'), '- Verify staging health before prod.\n');
  assert.equal(readFileSync(guide, 'utf8'), `# Alpha\n\n## Topic pages in \`~/bank/groups/alpha/howto/\`\n${pointer}\n`);

  const revertRes = applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(revertRes.ok, true);
  assert.equal(existsSync(howto), false);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
});

test('accepted decision commits its single touched target with exact Bank-Learn trailer', () => {
  const specs = [
    {
      target: 'me.md',
      setup: (bank: string) => writeFileSync(join(bank, 'me.md'), '# Me\n'),
      want: '# Me\n- Learned one.\n',
    },
    {
      target: 'groups/alpha/guide.md',
      setup: (bank: string) => writeFileSync(join(bank, 'groups', 'alpha', 'guide.md'), '# Alpha\n'),
      want: '# Alpha\n- Learned one.\n',
    },
    {
      target: 'groups/alpha/howto/ops.md',
      setup: () => {},
      want: '- Learned one.\n',
    },
  ];
  for (const spec of specs) {
    const { bank } = makeGitBank();
    spec.setup(bank);
    recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'add', target: spec.target, before: '', text: '- Learned one.' },
    ], { bank, now: AT });
    commitBaseline(bank);
    const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
    assert.equal(res.ok, true, spec.target);
    assert.equal(readFileSync(join(bank, spec.target), 'utf8'), spec.want, spec.target);
    const commits = commitShas(bank);
    assert.equal(commits.length, 2, spec.target);
    assert.deepEqual(filesOf(bank, commits[1]), [spec.target]);
    assert.match(messageOf(bank, commits[1]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'), spec.target);
  }
});

test('two-file proposal commits both target files in one commit with one trailer', () => {
  const { bank } = makeGitBank();
  writeFileSync(join(bank, 'groups', 'alpha', 'guide.md'), '# Alpha\n');
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- When deploying, read `deploy-check.md` first.' },
    ],
  }], { bank, now: AT });
  commitBaseline(bank);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  const commits = commitShas(bank);
  assert.equal(commits.length, 2);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md', 'groups/alpha/howto/deploy-check.md']);
  const msg = messageOf(bank, commits[1]);
  assert.equal(msg.match(/^Bank-Learn:/gm)?.length, 1);
  assert.match(msg, new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
});

test('batch accept makes one trailer commit per decision with only its own files', () => {
  const { bank } = makeGitBank();
  writeFileSync(join(bank, 'groups', 'alpha', 'guide.md'), '# Alpha\n');
  writeFileSync(join(bank, 'groups', 'beta', 'guide.md'), '# Beta\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Alpha rule.' },
    { group: 'beta', op: 'add', target: 'groups/beta/guide.md', before: '', text: '- Beta rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1, 2], status: 'accepted', at: AT }, { bank }).ok, true);
  const commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md']);
  assert.deepEqual(filesOf(bank, commits[2]), ['groups/beta/guide.md']);
  assert.match(messageOf(bank, commits[1]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#2$`, 'm'));
});

test('pre-existing dirty target edit is committed plain first, then trailer commit keeps both changes', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  writeFileSync(guide, '# Alpha\n- Manual rule.\n');
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Manual rule.\n- Learned rule.\n');
  const commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md']);
  assert.equal(/Bank-Learn:/.test(messageOf(bank, commits[1])), false);
  assert.deepEqual(filesOf(bank, commits[2]), ['groups/alpha/guide.md']);
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
  assert.equal(g(bank, 'status', '--porcelain', '--', 'groups/alpha/guide.md').trim(), '');
});

test('other dirty, staged and untracked bank files stay out of decision commits', () => {
  const { bank } = makeGitBank();
  writeFileSync(join(bank, 'groups', 'alpha', 'guide.md'), '# Alpha\n');
  mkdirSync(join(bank, 'knowledge'), { recursive: true });
  const other = join(bank, 'knowledge', 'other.md');
  const staged = join(bank, 'knowledge', 'staged.md');
  writeFileSync(other, 'base\n');
  writeFileSync(staged, 'staged base\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  writeFileSync(other, 'modified\n');
  writeFileSync(staged, 'staged change\n');
  g(bank, 'add', 'knowledge/staged.md');
  writeFileSync(join(bank, 'knowledge', 'untracked.md'), 'new\n');
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  const commits = commitShas(bank);
  assert.equal(commits.length, 2);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md']);
  const status = g(bank, 'status', '--porcelain', '-uall').split(/\r?\n/).filter(Boolean);
  assert.ok(status.some(l => l.startsWith(' M') && l.endsWith('knowledge/other.md')), status.join('\n'));
  assert.ok(status.some(l => l.startsWith('M ') && l.endsWith('knowledge/staged.md')), status.join('\n'));
  assert.ok(status.includes('?? knowledge/untracked.md'), status.join('\n'));
  assert.equal(readFileSync(other, 'utf8'), 'modified\n');
  assert.equal(readFileSync(staged, 'utf8'), 'staged change\n');
  assert.equal(g(bank, 'show', 'HEAD:knowledge/other.md'), 'base\n');
  assert.equal(g(bank, 'show', 'HEAD:knowledge/staged.md'), 'staged base\n');
});

test('revert commits touched targets with Bank-Learn trailer', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule toggle.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  let commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.deepEqual(filesOf(bank, commits[2]), ['groups/alpha/guide.md']);
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  commits = commitShas(bank);
  assert.equal(commits.length, 5);
  assert.deepEqual(filesOf(bank, commits[4]), ['groups/alpha/guide.md']);
  assert.match(messageOf(bank, commits[4]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
});

test('stale .git/index.lock is cleared before the decision commit', () => {
  const { bank } = makeGitBank();
  writeFileSync(join(bank, 'groups', 'alpha', 'guide.md'), '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  const lock = join(bank, '.git', 'index.lock');
  writeFileSync(lock, '');
  const old = Date.now() / 1000 - 3600;
  utimesSync(lock, old, old);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(existsSync(lock), false);
  const commits = commitShas(bank);
  assert.equal(commits.length, 2);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md']);
  assert.match(messageOf(bank, commits[1]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
});

test('commit failure restores target files and returns proposal to waiting with reason', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  const hook = join(bank, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "hook failed" >&2\nexit 1\n');
  chmodSync(hook, 0o755);

  const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].ok, false);
  assert.equal(res.results[0].status, 'waiting');
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.match(p.decision.reason, /commit failed/);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  assert.equal(g(bank, 'status', '--porcelain', '--', 'groups/alpha/guide.md').trim(), '');
  assert.equal(commitShas(bank).length, 1);

  writeFileSync(guide, '# Alpha\n- Manual.\n');
  const res2 = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res2.ok, false);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Manual.\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('decision commit and bank sync serialize on the shared lock without index.lock failure', async t => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Concurrent rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  const hook = join(bank, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\ntouch .git/sync-in-hook\nsleep 0.3\n');
  chmodSync(hook, 0o755);
  mkdirSync(join(bank, 'knowledge'), { recursive: true });
  writeFileSync(join(bank, 'knowledge', 'dirty.md'), '# Dirty\n');
  const env = { ...process.env, MEMORY_BANK: bank };
  const sync = spawnProc(process.execPath, [SCRIPT, 'sync'], { cwd: bank, env, t });
  await waitUntil(() => existsSync(join(bank, '.git', 'sync-in-hook')));
  const ldUrl = new URL('./learn-decisions.ts', import.meta.url).href;
  const decide = spawnProc(process.execPath, ['--input-type=module', '-e', `
    import { applyDecisionsBatch } from ${JSON.stringify(ldUrl)};
    const res = applyDecisionsBatch(${JSON.stringify(DAY)}, { numbers: [1], status: 'accepted', at: ${JSON.stringify(AT)} }, { bank: ${JSON.stringify(bank)} });
    if (!res.ok) { console.error(JSON.stringify(res.results)); process.exit(1); }
  `], { cwd: bank, env, t });
  const [syncRes, decideRes] = await Promise.all([sync.done, decide.done]);
  assert.equal(syncRes.code, 0, syncRes.out + syncRes.err);
  assert.equal(decideRes.code, 0, decideRes.out + decideRes.err);
  assert.doesNotMatch(syncRes.out + syncRes.err + decideRes.out + decideRes.err, /index\.lock|commit failed/);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Concurrent rule.\n');
  const trailer = g(bank, 'log', '--all', '--format=%H', '--grep=^Bank-Learn: ').split(/\r?\n/).filter(Boolean);
  assert.equal(trailer.length, 1);
  assert.deepEqual(filesOf(bank, trailer[0]), ['groups/alpha/guide.md']);
  assert.match(messageOf(bank, trailer[0]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
  g(bank, 'fsck', '--no-progress');
});

test('target with a pre-existing secret is committed by neither manual nor decision commit', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  writeFileSync(guide, `# Alpha\n- Manual ${fakeAws}.\n`);

  const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].ok, false);
  assert.match(res.results[0].message, /groups\/alpha\/guide\.md/);
  assert.match(res.results[0].message, /aws key/);
  assert.doesNotMatch(res.results[0].message, new RegExp(fakeAws));
  assert.equal(commitShas(bank).length, 1);
  assert.equal(readFileSync(guide, 'utf8'), `# Alpha\n- Manual ${fakeAws}.\n`);
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.doesNotMatch(p.decision.reason, new RegExp(fakeAws));
});

test('target change made while waiting for the sync lock survives the decision commit', async t => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned after wait.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  const token = acquireBankSyncLock(bank);
  assert.notEqual(token, null);
  try {
    const marker = join(bank, '.git', 'decide-waiting');
    const ldUrl = new URL('./learn-decisions.ts', import.meta.url).href;
    const decide = spawnProc(process.execPath, ['--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs';
      import { applyDecisionsBatch } from ${JSON.stringify(ldUrl)};
      writeFileSync(${JSON.stringify(marker)}, 'waiting');
      const res = applyDecisionsBatch(${JSON.stringify(DAY)}, { numbers: [1], status: 'accepted', at: ${JSON.stringify(AT)} }, { bank: ${JSON.stringify(bank)} });
      if (!res.ok) { console.error(JSON.stringify(res.results)); process.exit(1); }
    `], { cwd: bank, t });
    await waitUntil(() => existsSync(marker));
    writeFileSync(guide, '# Alpha\n- Manual while waiting.\n');
    releaseBankSyncLock(bank, token);
    const res = await decide.done;
    assert.equal(res.code, 0, res.out + res.err);
  } finally {
    releaseBankSyncLock(bank, token);
  }
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Manual while waiting.\n- Learned after wait.\n');
  const commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.deepEqual(filesOf(bank, commits[1]), ['groups/alpha/guide.md']);
  assert.equal(/Bank-Learn:/.test(messageOf(bank, commits[1])), false);
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
});

test('staged-only target edit is committed without loss and decision commits with trailer', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  writeFileSync(guide, '# Alpha\n- Staged manual.\n');
  g(bank, 'add', 'groups/alpha/guide.md');
  writeFileSync(guide, '# Alpha\n');

  const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res.ok, true, JSON.stringify(res.results));
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Staged manual.\n- Learned rule.\n');
  const commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.equal(g(bank, 'show', `${commits[1]}:groups/alpha/guide.md`), '# Alpha\n- Staged manual.\n');
  assert.equal(/Bank-Learn:/.test(messageOf(bank, commits[1])), false);
  assert.equal(g(bank, 'show', `${commits[2]}:groups/alpha/guide.md`), '# Alpha\n- Staged manual.\n- Learned rule.\n');
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
  assert.equal(g(bank, 'status', '--porcelain', '--', 'groups/alpha/guide.md').trim(), '');
});

test('target with both staged and worktree edits keeps both changes', () => {
  const { bank } = makeGitBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Learned rule.' },
  ], { bank, now: AT });
  commitBaseline(bank);
  writeFileSync(guide, '# Alpha\n- Staged manual.\n');
  g(bank, 'add', 'groups/alpha/guide.md');
  writeFileSync(guide, '# Alpha\n- Staged manual.\n- Worktree manual.\n');

  const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res.ok, true, JSON.stringify(res.results));
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Staged manual.\n- Worktree manual.\n- Learned rule.\n');
  const commits = commitShas(bank);
  assert.equal(commits.length, 3);
  assert.equal(g(bank, 'show', `${commits[1]}:groups/alpha/guide.md`), '# Alpha\n- Staged manual.\n- Worktree manual.\n');
  assert.equal(/Bank-Learn:/.test(messageOf(bank, commits[1])), false);
  assert.match(messageOf(bank, commits[2]), new RegExp(`^Bank-Learn: ${DAY}#1$`, 'm'));
});

test('paired howto and guide pointer write neither file when one target fails validation', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'bad-secret.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/bad-secret.md', before: '', text: '- Safe howto rule.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '../escape.md' },
    ],
  }], { bank, now: AT });

  const stored = readDayProposals(DAY, { bank });
  stored[0].targets[1].target = 'groups/alpha/../../outside.md';
  writeFileSync(join(bank, 'groups', 'learn', `${DAY}.jsonl`), JSON.stringify(stored[0]) + '\n');

  const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(res.ok, false);
  assert.equal(existsSync(howto), false);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('accepting an add whose line already exists and undoing it leaves the file unchanged', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- Existing.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Existing.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('accepting a delete of an absent line is a no-op and undo leaves the file unchanged', () => {
  for (const [original, target] of [
    ['# Alpha\n- Other.\n', '- Gone.'],
    ['# Beta\n- Read the guide.\n', '- Read the report.'],
    ['# Alpha\n- Deploy service to production.\n', '- Deploy service to staging.'],
  ]) {
    const { guide, decide } = decideDelete(original, target);
    assert.equal(decide('accepted').ok, true);
    assert.equal(readFileSync(guide, 'utf8'), original);

    assert.equal(decide('waiting').ok, true);
    assert.equal(readFileSync(guide, 'utf8'), original);
  }
});

test('accepting an edit whose change is already present and undoing it leaves the file unchanged', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- New rule.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Old rule.', text: '- New rule.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('accepting a reworded delete fails as target changed while an already gone delete is a no-op', () => {
  const { bank } = makeBank();
  const guideA = join(bank, 'groups', 'alpha', 'guide.md');
  const guideB = join(bank, 'groups', 'beta', 'guide.md');
  writeFileSync(guideA, '# Alpha\n- Always do X, except on Friday.\n');
  writeFileSync(guideB, '# Beta\n- Other.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Always do X.', text: '- Always do X.' },
    { group: 'beta', op: 'delete', target: 'groups/beta/guide.md', before: '- Gone.', text: '- Gone.' },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /changed since run/
  );
  assert.equal(readFileSync(guideA, 'utf8'), '# Alpha\n- Always do X, except on Friday.\n');
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.match(p.decision.reason, /changed since run/);

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guideB, 'utf8'), '# Beta\n- Other.\n');
});

test('undoing a delete restores the line at its original position', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n\n## Rules\n- One.\n- Two.\n- Three.\n\n## Other\n- Last.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Two.', text: '- Two.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n- Three.\n\n## Other\n- Last.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('undoing multiple deletes in one file restores them in original order', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- One.\n- Two.\n- Three.\n- Four.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [{
    op: 'delete',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Two.', text: '- Two.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '- Three.', text: '- Three.' },
    ],
  }], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- One.\n- Four.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('undoing a delete restores a removed copy when two identical lines existed', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- Same\n- Same\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Same', text: '- Same' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Same\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('undoing a delete leaves one copy when the line was re-added by hand', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Rule\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Rule', text: '- Rule' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
  writeFileSync(guide, '# Alpha\n- Rule\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Rule\n');
});

test('undoing a delete restores the line under its heading after a line was inserted above', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n\n## Rules\n- One.\n- Two.\n- Three.\n\n## Other\n- Last.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Two.', text: '- Two.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- One.\n- Three.\n\n## Other\n- Last.\n');
  writeFileSync(guide, '# Alpha\n- New.\n\n## Rules\n- One.\n- Three.\n\n## Other\n- Last.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- New.\n\n## Rules\n- One.\n- Two.\n- Three.\n\n## Other\n- Last.\n');
});

test('undoing a delete fails when both recorded neighbours are gone', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- One.\n- Two.\n- Three.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Two.', text: '- Two.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  writeFileSync(guide, '# Alpha\n- Changed.\n- Other.\n');

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }),
    /cannot revert/
  );
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Changed.\n- Other.\n');
});

test('undoing a delete of the only line restores its original trailing newline state', () => {
  for (const original of ['- Rule\n', '- Rule']) {
    const { bank } = makeBank();
    const guide = join(bank, 'groups', 'alpha', 'guide.md');
    writeFileSync(guide, original);
    recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Rule', text: '- Rule' },
    ], { bank, now: AT });

    applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
    assert.equal(readFileSync(guide, 'utf8'), '');

    applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
    assert.equal(readFileSync(guide, 'utf8'), original);
  }
});

test('accepting a delete whose line differs only by case fails as changed since run', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- always do x.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Always do X.', text: '- Always do X.' },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /changed since run/
  );
  assert.equal(readFileSync(guide, 'utf8'), original);
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('accepting a delete of a short reworded line fails as changed since run', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n- Always do Y.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Always do X.', text: '- Always do X.' },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /changed since run/
  );
  assert.equal(readFileSync(guide, 'utf8'), original);
});

function decideDelete(original: string, line: string) {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: line, text: line },
  ], { bank, now: AT });
  const decide = (status: string) => applyDecisionsBatch(DAY, { numbers: [1], status, at: AT }, { bank });
  return { bank, guide, decide };
}

test('undoing a delete between two blank lines restores the untouched file', () => {
  const original = '# Alpha\n\n## Rules\n\n- Rule\n\n## Other\n\n- Last.\n';
  const { guide, decide } = decideDelete(original, '- Rule');

  assert.equal(decide('accepted').ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n\n\n## Other\n\n- Last.\n');

  assert.equal(decide('waiting').ok, true);
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('undoing a delete refuses when both neighbours and the heading are gone', () => {
  for (const [original, edited] of [
    ['## Rules\n- Rule\n', '## Other\n'],
    ['## Rules\n\n- Rule\n\n', '## Other\n\n'],
  ]) {
    const { bank, guide, decide } = decideDelete(original, '- Rule');
    assert.equal(decide('accepted').ok, true);
    writeFileSync(guide, edited);

    const res = decide('waiting');
    assert.equal(res.ok, false);
    assert.match(res.results[0].message || '', /cannot revert/);
    assert.equal(readFileSync(guide, 'utf8'), edited);
    assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');
  }
});

test('undoing a delete whose neighbours are gone restores it inside its own heading section', () => {
  const { guide, decide } = decideDelete('## Rules\n- Keep.\n- Rule\n- Tail.\n## Other\n', '- Rule');
  assert.equal(decide('accepted').ok, true);
  writeFileSync(guide, '## Rules\n## Other\n');

  assert.equal(decide('waiting').ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '## Rules\n- Rule\n## Other\n');
});

test('accepting a delete whose line was reordered and re-inflected fails as changed since run', () => {
  const { bank, guide, decide } = decideDelete('# Alpha\n- Backups must be encrypted.\n', '- Always encrypt backups.');

  const res = decide('accepted');
  assert.equal(res.ok, false);
  assert.match(res.results[0].message || '', /changed since run/);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Backups must be encrypted.\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('undoing a delete never restores it under another heading that holds an identical neighbour line', () => {
  for (const edited of ['## A\n- Replaced\n## B\n- Keep\n', '## B\n- Keep\n']) {
    const { bank, guide, decide } = decideDelete('## A\n- Keep\n- Target\n- Tail\n## B\n- Keep\n', '- Target');
    assert.equal(decide('accepted').ok, true);
    writeFileSync(guide, edited);

    const res = decide('waiting');
    assert.equal(readFileSync(guide, 'utf8'), edited);
    assert.equal(res.ok, false);
    assert.match(res.results[0].message || '', /cannot revert/);
    assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');
  }
});

test('undoing a delete restores it right below its heading when only the heading survives', () => {
  const { guide, decide } = decideDelete('## A\n- Rule\n- Tail\n## B\n- Last\n', '- Rule');
  assert.equal(decide('accepted').ok, true);
  writeFileSync(guide, '## A\n- Replaced\n## B\n- Last\n');

  assert.equal(decide('waiting').ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '## A\n- Rule\n- Replaced\n## B\n- Last\n');
});

test('accepting an edit that changes nothing writes nothing so undo succeeds after a later manual edit', () => {
  for (const [original, before] of [
    ['# Alpha\n- Same\n', '- Same'],
    ['# Alpha\n  - Same\n', '- Same'],
    ['# Alpha\n- Same\n', 'Same'],
  ]) {
    const { bank } = makeBank();
    const guide = join(bank, 'groups', 'alpha', 'guide.md');
    writeFileSync(guide, original);
    recordProposalsWithRefs(DAY, [
      { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before, text: '- Same' },
    ], { bank, now: AT });

    applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
    assert.equal(readFileSync(guide, 'utf8'), original);
    assert.deepEqual(readDayProposals(DAY, { bank })[0].writtenEdits, [{ written: false }]);
    writeFileSync(guide, '# Alpha\n- Something else.\n');

    const res = applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
    assert.equal(res.ok, true);
    assert.equal(res.results[0].status, 'waiting');
    assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Something else.\n');
  }
});

test('accepting a delete whose line was reworded with other quantifiers fails as changed since run', () => {
  const original = '# Alpha\n- Ensure every backup is encrypted.\n';
  const { bank, guide, decide } = decideDelete(original, '- Encrypt all backups.');

  const res = decide('accepted');
  assert.equal(res.ok, false);
  assert.match(res.results[0].message || '', /changed since run/);
  assert.equal(readFileSync(guide, 'utf8'), original);
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
});

test('undoing a delete on an untouched file restores it when a repeated heading follows closely', () => {
  const original = '## A\n### Notes\n- a\n- b\n- c\n- d\n- Target\n- z\n## B\n### Notes\n- y\n';
  const { guide, decide } = decideDelete(original, '- Target');
  assert.equal(decide('accepted').ok, true);

  assert.equal(decide('waiting').ok, true);
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('undo of interleaved add targets keeps existing rules and removes accepted ones', () => {
  const { bank } = makeBank();
  const alphaPath = join(bank, 'groups', 'alpha', 'guide.md');
  const betaPath = join(bank, 'groups', 'beta', 'guide.md');
  const alphaBefore = '# Alpha\n- Existing A\n';
  const betaBefore = '# Beta\n- Existing B\n';
  mkdirSync(join(bank, 'groups', 'beta'), { recursive: true });
  writeFileSync(alphaPath, alphaBefore);
  writeFileSync(betaPath, betaBefore);

  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- Existing A' },
      { group: 'beta', target: 'groups/beta/guide.md', text: '- Existing B' },
      { group: 'alpha', target: 'groups/alpha/guide.md', text: '- New A' },
    ],
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(alphaPath, 'utf8'), '# Alpha\n- Existing A\n- New A\n');
  assert.equal(readFileSync(betaPath, 'utf8'), betaBefore);

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(alphaPath, 'utf8'), alphaBefore);
  assert.equal(readFileSync(betaPath, 'utf8'), betaBefore);
});

test('a merged global me.md add with case variants and different sections writes once under the first section and take back removes it once', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Rules\n- Keep replies short.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Keep X.', section: 'Rules' },
    { group: 'beta', op: 'add', target: 'me.md', before: '', text: '-  keep   x.', section: 'Delivery' },
  ], { bank, now: AT });
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.targets.length, 2);

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- Keep replies short.\n- Keep X.\n');
  assert.equal(readFileSync(me, 'utf8').includes('## Delivery'), false);

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), original);
});

test('add naming an existing Newly learned section lands there and an absent one is refused without writing', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Newly learned\n- Old.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Fresh rule.', section: 'Newly learned' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Newly learned\n- Old.\n- Fresh rule.\n');

  const original = '# Me\n\n## Rules\n- Keep.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY2, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Another rule.', section: 'Newly learned' },
  ], { bank, now: AT });
  assert.throws(
    () => applyDecision(DAY2, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /section not found/
  );
  assert.equal(readFileSync(me, 'utf8'), original);
  const [stored] = readDayProposals(DAY2, { bank });
  assert.equal(stored.decision.status, 'waiting');
  assert.match(stored.decision.reason, /section not found/);
});

test('take back removes only the recorded written line and leaves an undashed owner duplicate', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Rule.\n');

  writeFileSync(me, '# Me\nRule.\n- Rule.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\nRule.\n');
});

test('take back of two identical dashed lines removes the recorded one', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n- Existing\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Existing\n- Rule.\n');

  writeFileSync(me, '# Me\n- Rule.\n- Existing\n- Rule.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Rule.\n- Existing\n');
});

test('creating and taking back a section preserves eol, trailing newline and trailing blank lines exactly', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const originals = ['# Me\n', '# Me', '# Me\n\n', '# Me\r\n', '# Me\r\n\r\n'];
  originals.forEach((original, i) => {
    writeFileSync(me, original);
    recordProposalsWithRefs(DAY, [
      { group: 'me', op: 'add', target: 'me.md', before: '', text: `- Learned rule ${i}.`, section: 'Deploy' },
    ], { bank, now: AT });
    applyDecision(DAY, { numbers: [i + 1], status: 'accepted', at: AT }, { bank });
    const written = readFileSync(me, 'utf8');
    assert.ok(written.includes('## Deploy'), original);
    assert.ok(written.includes(`- Learned rule ${i}.`), original);
    applyDecision(DAY, { numbers: [i + 1], status: 'waiting', at: AT }, { bank });
    assert.equal(readFileSync(me, 'utf8'), original);
  });
});

test('appending to an existing section or the file end keeps an absent final newline on take back', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Rules\n- One.');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Two.', section: 'Rules' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- One.\n- Two.');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- One.');

  writeFileSync(me, '# Me\n- One.');
  recordProposalsWithRefs(DAY2, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Three.' },
  ], { bank, now: AT });
  applyDecision(DAY2, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- One.\n- Three.');
  applyDecision(DAY2, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- One.');
});

test('punctuation variants of one global me.md rule are one proposal, write one line once, and take back restores', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Rules\n- Keep it simple.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'me.md', before: '', text: '- Keep replies short.', section: 'Rules' },
    { group: 'beta', op: 'add', target: 'me.md', before: '', text: 'Keep replies short', section: 'Delivery' },
  ], { bank, now: AT });
  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets.length, 2);

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Rules\n- Keep it simple.\n- Keep replies short.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), original);
});

test('merged global me.md edit under different sections writes once in the section that holds the line and take back restores', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Rules\n- Keep replies short.\n\n## Delivery\n- Ship on Friday.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'me.md', before: '- keep replies short.', text: '- Be brief.', section: 'Delivery' },
    { group: 'beta', op: 'edit', target: 'me.md', before: '- Keep replies short.', text: '- Be brief.', section: 'Rules' },
  ], { bank, now: AT });
  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets.length, 2);

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(
    readFileSync(me, 'utf8'),
    '# Me\n\n## Rules\n- Be brief.\n\n## Delivery\n- Ship on Friday.\n'
  );

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), original);

  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  assert.equal(readCases('alpha', bank).length, 1);
  assert.equal(readCases('beta', bank).length, 1);
  assert.equal(readFileSync(me, 'utf8'), original);
});

test('merged global me.md edit whose line is in none of the named sections fails without writing', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Rules\n- Keep replies short.\n\n## Delivery\n- Ship on Friday.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'me.md', before: '- Keep replies short.', text: '- Keep replies short and kind.', section: 'Delivery' },
    { group: 'beta', op: 'edit', target: 'me.md', before: '- Keep replies short.', text: '- Keep replies short and kind.', section: 'Elsewhere' },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /changed since run/
  );
  assert.equal(readFileSync(me, 'utf8'), original);
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.match(p.decision.reason, /section|line not found/);
});

test('take back removes nothing when the written line was edited or only an unrelated duplicate matches', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n- Existing\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Existing\n- Rule.\n');

  writeFileSync(me, '# Me\n- Existing\n- Rule changed.\n');
  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }),
    /cannot revert/
  );
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Existing\n- Rule changed.\n');
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');

  writeFileSync(me, '# Me\n- Existing\n- Rule changed.\n\n## Other\n- Rule.\n- Tail.\n');
  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }),
    /cannot revert/
  );
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Existing\n- Rule changed.\n\n## Other\n- Rule.\n- Tail.\n');
});

test('take back finds the written line after an insertion above and removes only the recorded copy of a duplicate', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n- Existing\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Existing\n- Rule.\n');

  writeFileSync(me, '# Me\n- New.\n- Existing\n- Rule.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- New.\n- Existing\n');

  const second = makeBank();
  const meSecond = join(second.bank, 'me.md');
  writeFileSync(meSecond, '# Me\n- Existing\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank: second.bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank: second.bank });
  assert.equal(readFileSync(meSecond, 'utf8'), '# Me\n- Existing\n- Rule.\n');

  writeFileSync(meSecond, '# Me\n- Existing\n- Rule.\n- Rule.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank: second.bank });
  assert.equal(readFileSync(meSecond, 'utf8'), '# Me\n- Existing\n- Rule.\n');
});

test('take back of an add into an existing empty Newly learned section keeps the pre-existing heading', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Newly learned\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Fresh rule.', section: 'Newly learned' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Newly learned\n- Fresh rule.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), original);
});

test('edit and delete act only inside the named section and leave identical lines elsewhere', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n\n## A\n- Do the thing.\n\n## B\n- Do the thing.\n- Tail.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Do the thing.', text: '- Do it well.', section: 'B' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## A\n- Do the thing.\n\n## B\n- Do it well.\n- Tail.\n');
  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);

  recordProposalsWithRefs(DAY2, [
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Do the thing.', text: '- Do the thing.', section: 'B' },
  ], { bank, now: AT });
  applyDecision(DAY2, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## A\n- Do the thing.\n\n## B\n- Tail.\n');
  applyDecision(DAY2, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), original);
});

test('edit and delete naming a missing section or a line outside it fail without writing', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const original = '# Alpha\n\n## A\n- Only in A.\n\n## B\n- Other.\n';
  writeFileSync(guide, original);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Only in A.', text: '- Changed.', section: 'Missing' },
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Only in A.', text: '- Only in A.', section: 'Missing' },
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Only in A.', text: '- Changed.', section: 'B' },
    { group: 'alpha', op: 'delete', target: 'groups/alpha/guide.md', before: '- Only in A.', text: '- Only in A.', section: 'B' },
  ], { bank, now: AT });

  for (const number of [1, 2, 3, 4]) {
    const res = applyDecisionsBatch(DAY, { numbers: [number], status: 'accepted', at: AT }, { bank });
    assert.equal(res.ok, false, `proposal ${number}`);
    assert.match(res.results[0].message || '', /changed since run/);
    assert.equal(readFileSync(guide, 'utf8'), original, `proposal ${number}`);
    assert.equal(readDayProposals(DAY, { bank }).find(p => p.number === number)?.decision.status, 'waiting');
  }
});

test('take back removes nothing when the recorded index still matches exact text but both neighbors changed', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n- Before.\n- After.\n');
  recordProposalsWithRefs(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Rule.' },
  ], { bank, now: AT });
  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n- Before.\n- After.\n- Rule.\n');

  const changed = '# Me\n- Different one.\n- Different two.\n- Rule.\n- Different tail.\n';
  writeFileSync(me, changed);
  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }),
    /cannot revert/
  );
  assert.equal(readFileSync(me, 'utf8'), changed);
  assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'accepted');
});

test('conflicting edits for the same matched line fail without writing and leave the proposal waiting', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  const original = '# Me\n\n## Rules\n- Keep replies short.\n';
  writeFileSync(me, original);
  recordProposalsWithRefs(DAY, [
    {
      op: 'edit',
      targets: [
        { group: 'alpha', target: 'me.md', before: '- Keep replies short.', text: '- Be brief.', section: 'Rules' },
        { group: 'beta', target: 'me.md', before: '- Keep replies short.', text: '- Be concise.', section: 'Rules' },
      ],
    },
  ], { bank, now: AT });

  assert.throws(
    () => applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
    /conflicting edits for the same rule/
  );
  assert.equal(readFileSync(me, 'utf8'), original);
  const [p] = readDayProposals(DAY, { bank });
  assert.equal(p.decision.status, 'waiting');
  assert.match(p.decision.reason, /conflicting edits for the same rule/);
});

test('taking back a new howto file deletes it and does not delete a pre-existing howto file', () => {
  const { bank } = makeBank();
  const freshHowto = join(bank, 'groups', 'alpha', 'howto', 'fresh.md');
  const existingHowto = join(bank, 'groups', 'alpha', 'howto', 'existing.md');
  writeFileSync(existingHowto, '');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/howto/fresh.md', before: '', text: '- Fresh rule.' },
    { group: 'alpha', op: 'add', target: 'groups/alpha/howto/existing.md', before: '', text: '- Added to existing.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(existsSync(freshHowto), true);
  assert.equal(readFileSync(freshHowto, 'utf8'), '- Fresh rule.\n');

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(existsSync(freshHowto), false);

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(existingHowto, 'utf8'), '- Added to existing.\n');

  applyDecision(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank });
  assert.equal(existsSync(existingHowto), true);
  assert.equal(readFileSync(existingHowto, 'utf8'), '');
});

test('rejecting a proposal preserves verbatim legacy active case rows in cases.jsonl', () => {
  const { bank } = makeBank('learn-decisions-legacy-active-');
  const casesFile = join(bank, 'groups', 'alpha', 'cases.jsonl');
  const legacyLine = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'Keep local.', lesson: 'Keep local.', count: 1, status: 'active' });
  writeFileSync(casesFile, `${legacyLine}\n`);
  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- New rejected rule.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'rejected', at: AT }, { bank });
  const lines = readFileSync(casesFile, 'utf8').trim().split('\n');
  assert.equal(lines.includes(legacyLine), true);
  assert.equal(lines.some(l => l.includes('"rule":"New rejected rule."')), true);
  assert.deepEqual(readCases('alpha', bank), [{ rule: 'New rejected rule.', date: AT }]);
});

test('identical pointer already outside Topic pages still inserts under Topic pages and take back leaves outside copy intact', () => {
  const { bank } = makeBank('learn-decisions-ptr-outside-');
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const pointer = '- When deploying, read `deploy-check.md` first.';
  const topicPages = '## Topic pages in `~/bank/groups/alpha/howto/`';
  const before = `# Alpha\n\n${topicPages}\n- When reviewing, read \`review.md\` first.\n\n## Rules\n${pointer}\n`;
  writeFileSync(guide, before);
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check health.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
    ],
    guidePointer: pointer,
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(
    readFileSync(guide, 'utf8'),
    `# Alpha\n\n${topicPages}\n- When reviewing, read \`review.md\` first.\n${pointer}\n\n## Rules\n${pointer}\n`
  );

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('taking back a created Topic pages section preserves extra blank lines added after acceptance', () => {
  const heading = '## Topic pages in `~/bank/groups/alpha/howto/`';
  const pointer = '- When deploying, read `deploy-check.md` first.';

  // Before a following heading (trailing separator created)
  {
    const { bank } = makeBank('learn-decisions-extra-blank-mid-');
    const guide = join(bank, 'groups', 'alpha', 'guide.md');
    writeFileSync(guide, '# Alpha\n\n## Rules\n- Rule one.\n');
    recordProposalsWithRefs(DAY, [{
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check health.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
      ],
      guidePointer: pointer,
    }], { bank, now: AT });

    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
    assert.equal(readFileSync(guide, 'utf8'), `# Alpha\n\n${heading}\n${pointer}\n\n## Rules\n- Rule one.\n`);
    writeFileSync(guide, `# Alpha\n\n${heading}\n${pointer}\n\n\n## Rules\n- Rule one.\n`);

    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
    assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n\n## Rules\n- Rule one.\n');
  }

  // At EOF (no trailing separator created)
  {
    const { bank } = makeBank('learn-decisions-extra-blank-eof-');
    const guide = join(bank, 'groups', 'alpha', 'guide.md');
    writeFileSync(guide, '# Alpha\n');
    recordProposalsWithRefs(DAY, [{
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check health.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: pointer },
      ],
      guidePointer: pointer,
    }], { bank, now: AT });

    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
    assert.equal(readFileSync(guide, 'utf8'), `# Alpha\n\n${heading}\n${pointer}\n`);
    writeFileSync(guide, `# Alpha\n\n${heading}\n${pointer}\n\n`);

    assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
    assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n');
  }
});

test('two proposals sharing a created Topic pages section remove the empty heading when A is reverted before B', () => {
  const { bank } = makeBank('learn-decisions-shared-heading-seq-');
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const before = '# Alpha\n\n## Rules\n- Rule one.\n';
  writeFileSync(guide, before);
  const p1 = '- When deploying, read `deploy-check.md` first.';
  const p2 = '- When releasing, read `release-check.md` first.';
  recordProposalsWithRefs(DAY, [
    {
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check deploy.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p1 },
      ],
      guidePointer: p1,
    },
    {
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/release-check.md', before: '', text: '- Check release.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p2 },
      ],
      guidePointer: p2,
    },
  ], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1, 2], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('two proposals sharing a created Topic pages section across different days remove the empty heading when A is reverted before B', () => {
  const { bank } = makeBank('learn-decisions-shared-heading-days-');
  const day2 = '2027-01-02';
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const before = '# Alpha\n\n## Rules\n- Rule one.\n';
  writeFileSync(guide, before);
  const p1 = '- When deploying, read `deploy-check.md` first.';
  const p2 = '- When releasing, read `release-check.md` first.';
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check deploy.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p1 },
    ],
    guidePointer: p1,
  }], { bank, now: AT });
  recordProposalsWithRefs(day2, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/release-check.md', before: '', text: '- Check release.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p2 },
    ],
    guidePointer: p2,
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(day2, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(day2, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('two proposals sharing a created Topic pages section remove the empty heading when reverted in the same batch', () => {
  const { bank } = makeBank('learn-decisions-shared-heading-batch-');
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const before = '# Alpha\n\n## Rules\n- Rule one.\n';
  writeFileSync(guide, before);
  const p1 = '- When deploying, read `deploy-check.md` first.';
  const p2 = '- When releasing, read `release-check.md` first.';
  recordProposalsWithRefs(DAY, [
    {
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check deploy.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p1 },
      ],
      guidePointer: p1,
    },
    {
      op: 'add',
      targets: [
        { group: 'alpha', target: 'groups/alpha/howto/release-check.md', before: '', text: '- Check release.' },
        { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p2 },
      ],
      guidePointer: p2,
    },
  ], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1, 2], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1, 2], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('pre-existing empty Topic pages heading is preserved when a pointer added to it is reverted', () => {
  const { bank } = makeBank('learn-decisions-preexisting-empty-topic-');
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const before = '# Alpha\n\n## Topic pages in `~/bank/groups/alpha/howto/`\n\n## Rules\n- Rule one.\n';
  writeFileSync(guide, before);
  const p1 = '- When deploying, read `deploy-check.md` first.';
  recordProposalsWithRefs(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Check deploy.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: p1 },
    ],
    guidePointer: p1,
  }], { bank, now: AT });

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }).ok, true);
  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), before);
});

test('rolling back an already-accepted multiline guidePointer removes all its lines cleanly', () => {
  const { bank } = makeBank('learn-decisions-multiline-ptr-');
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const multiline = '- When deploying\nnow, read `deploy-check.md` first.';
  const heading = '## Topic pages in `~/bank/groups/alpha/howto/`';
  writeFileSync(guide, `# Alpha\n\n${heading}\n${multiline}\n\n## Rules\n- Rule one.\n`);
  writeRawProposal(DAY, {
    day: DAY,
    number: 1,
    op: 'add',
    guidePointer: multiline,
    targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: multiline }],
    writtenDeduped: true,
    writtenCaseFold: true,
    writtenEdits: [{
      written: true,
      line: multiline,
      index: 3,
      prevLine: heading,
      nextLine: '',
      createdHeading: 'Topic pages in `~/bank/groups/alpha/howto/`',
      createdSeparator: false,
    }],
    decision: { status: 'accepted', at: AT },
  }, bank);

  assert.equal(applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank }).ok, true);
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n\n## Rules\n- Rule one.\n');
});
