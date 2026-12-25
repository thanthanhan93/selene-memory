import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { readCases, withGroupWriteLock } from './group-memory.mjs';
import {
  applyDecisionsBatch,
  totalWaitingProposals,
  validateWriteTarget,
} from './learn-decisions.mjs';

function applyDecision(day, opts, ctx = {}) {
  const batch = applyDecisionsBatch(day, opts, ctx);
  const failed = batch.results.find(r => !r.ok);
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

test('me.md accept appends under ## Newly learned with dash and revert removes empty section', () => {
  const { bank } = makeBank();
  const me = join(bank, 'me.md');
  writeFileSync(me, '# Me\n\n## Core\n- Keep it simple.\n');

  recordProposals(DAY, [
    { group: 'me', op: 'add', target: 'me.md', before: '', text: 'First learned rule.' },
    { group: 'me', op: 'add', target: 'me.md', before: '', text: '- Second learned rule.' },
  ], { bank, now: AT });

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(
    readFileSync(me, 'utf8'),
    '# Me\n\n## Core\n- Keep it simple.\n\n## Newly learned\n- First learned rule.\n'
  );

  applyDecision(DAY, { numbers: [2], status: 'accepted', at: AT }, { bank });
  assert.equal(
    readFileSync(me, 'utf8'),
    '# Me\n\n## Core\n- Keep it simple.\n\n## Newly learned\n- First learned rule.\n- Second learned rule.\n'
  );

  applyDecision(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(
    readFileSync(me, 'utf8'),
    '# Me\n\n## Core\n- Keep it simple.\n\n## Newly learned\n- Second learned rule.\n'
  );

  applyDecision(DAY, { numbers: [2], status: 'waiting', at: AT }, { bank });
  assert.equal(readFileSync(me, 'utf8'), '# Me\n\n## Core\n- Keep it simple.\n');
});

test('accepted<->rejected transitions undo prior side effects and onlyIfWaiting blocks stale clicks', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposals(DAY, [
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
  assert.equal(readCases('alpha', bank)[0].status, 'dropped');

  applyDecision(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- Rule toggle.\n');
  assert.equal(readCases('alpha', bank).length, 0);
});

test('rejecting a proposed delete records nothing in cases.jsonl', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  writeFileSync(guide, '# Alpha\n- Keep this rule.\n');

  recordProposals(DAY, [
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

  recordProposals(DAY, [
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

function runWorkerScript(code, env = {}) {
  return new Promise((resolve, reject) => {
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

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Concurrent decision.' },
  ], { bank, now: AT });

  const gmUrl = new URL('./group-memory.mjs', import.meta.url).href;
  const lpUrl = new URL('./learn-proposals.mjs', import.meta.url).href;
  const ldUrl = new URL('./learn-decisions.mjs', import.meta.url).href;

  // Process A mirrors commitGroupRun: group lock first, brief hold, then proposals lock.
  const learnProc = runWorkerScript(`
    import { withGroupWriteLock } from ${JSON.stringify(gmUrl)};
    import { recordProposals } from ${JSON.stringify(lpUrl)};
    const bank = ${JSON.stringify(bank)};
    const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    withGroupWriteLock('alpha', bank, () => {
      console.log('group_locked');
      sleep(250);
      recordProposals(${JSON.stringify(DAY)}, [
        { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Concurrent proposal.' },
      ], { bank, now: ${JSON.stringify(AT)} });
    });
  `);

  // Wait briefly so Process A holds the group lock while Process B starts applyDecisionsBatch.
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

  recordProposals(DAY, [
    { group: 'alpha', op: 'add', target: 'groups/alpha/guide.md', before: '', text: '- Locked write.' },
  ], { bank, now: AT });

  withGroupWriteLock('alpha', bank, () => {
    assert.throws(
      () => applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank }),
      /group write alpha|lock held/i
    );
    assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
    assert.equal(readDayProposals(DAY, { bank })[0].decision.status, 'waiting');
  });
});

test('paired new howto page and guide pointer share one proposal and apply or revert together', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'deploy-check.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposals(DAY, [{
    op: 'add',
    targets: [
      { group: 'alpha', target: 'groups/alpha/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
      { group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- When deploying, read ~/bank/groups/alpha/howto/deploy-check.md first.' },
    ],
    guidePointer: '- When deploying, read ~/bank/groups/alpha/howto/deploy-check.md first.',
  }], { bank, now: AT });

  assert.equal(existsSync(howto), false);
  const acceptRes = applyDecisionsBatch(DAY, { numbers: [1], status: 'accepted', at: AT }, { bank });
  assert.equal(acceptRes.ok, true);
  assert.equal(readFileSync(howto, 'utf8'), '- Verify staging health before prod.\n');
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n- When deploying, read ~/bank/groups/alpha/howto/deploy-check.md first.\n');

  const revertRes = applyDecisionsBatch(DAY, { numbers: [1], status: 'waiting', at: AT }, { bank });
  assert.equal(revertRes.ok, true);
  assert.equal(readFileSync(howto, 'utf8'), '');
  assert.equal(readFileSync(guide, 'utf8'), '# Alpha\n');
});

test('paired howto and guide pointer write neither file when one target fails validation', () => {
  const { bank } = makeBank();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  const howto = join(bank, 'groups', 'alpha', 'howto', 'bad-secret.md');
  writeFileSync(guide, '# Alpha\n');

  recordProposals(DAY, [{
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
