import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, spawnBank } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { recordProposalsWithRefs, readDayProposals } from '../../entity/learn-proposals.ts';
import { today } from '../../infra/time.ts';

const DAY = today(new Date('2026-12-21T12:00:00.000Z'));
const AT = '2026-12-21T12:00:00.000Z';

function setup() {
  const dir = tmp('group-proposals-cli-');
  const bank = join(dir, 'bank');
  mkdirSync(bank, { recursive: true });
  recordProposalsWithRefs(DAY, [
    {
      group: 'alpha',
      op: 'add',
      target: 'groups/alpha/guide.md',
      before: '',
      text: '- Run tests before commit.',
      ownerWords: 'run tests',
      agentReply: 'OK.',
    },
    {
      group: 'alpha',
      op: 'add',
      target: 'me.md',
      before: '',
      text: '- Keep answers concise.',
      ownerWords: 'keep concise',
      agentReply: '',
    },
  ], { bank, now: AT });
  return { dir, bank, env: { ...process.env, MEMORY_BANK: bank } };
}

test('CLI explain (file JSON array and stdin JSONL), decide, and proposals', async () => {
  const { dir, bank, env } = setup();
  const explainFile = join(dir, 'explain.json');
  writeFileSync(explainFile, JSON.stringify([
    {
      number: 1,
      title: 'Tests first',
      situation: 'Commit without tests.',
      rule: 'Chay test truoc khi commit.',
      reason: 'Prevent regressions.',
      recommendation: 'accept',
    },
  ]));

  const rExplainFile = spawnBank(['group', 'explain', '--day', DAY, '--file', explainFile], { env });
  assert.equal(rExplainFile.status, 0, rExplainFile.stderr);

  const jsonl = JSON.stringify({
    number: 2,
    title: 'Concise replies',
    situation: 'Long reply.',
    rule: 'Tra loi ngan gon.',
    reason: 'Easier to scan.',
    recommendation: 'accept',
  }) + '\n';
  const rExplainStdin = await runBank(['group', 'explain', '--day', DAY], { env, input: jsonl, stdinIsTerminal: false });
  assert.equal(rExplainStdin.status, 0, rExplainStdin.stderr);

  const rDecide = await runBank([
    'group', 'decide',
    '--day', DAY,
    '--status', 'rejected',
    '--numbers', '2',
    '--reason', 'already covered',
    '--at', AT,
  ], { env });
  assert.equal(rDecide.status, 0, rDecide.stderr);

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored[0].title, 'Tests first');
  assert.equal(stored[1].title, 'Concise replies');
  assert.deepEqual(stored[1].decision, { status: 'rejected', at: AT, reason: 'already covered' });

  const rDays = await runBank(['group', 'proposals', '--days', '--json'], { env });
  assert.equal(rDays.status, 0, rDays.stderr);
  assert.deepEqual(JSON.parse(rDays.stdout), [{ day: DAY, count: 2, waiting: 1 }]);

  const rDay = await runBank(['group', 'proposals', '--day', DAY, '--json'], { env });
  assert.equal(rDay.status, 0, rDay.stderr);
  assert.equal(JSON.parse(rDay.stdout).length, 2);

  const rFile = await runBank(['group', 'proposals', '--file', 'groups/alpha/guide.md', '--json'], { env });
  assert.equal(rFile.status, 0, rFile.stderr);
  const byFile = JSON.parse(rFile.stdout);
  assert.equal(byFile.length, 1);
  assert.equal(byFile[0].number, 1);

  const rPlain = await runBank(['group', 'proposals', '--days'], { env });
  assert.equal(rPlain.status, 0, rPlain.stderr);
  assert.match(rPlain.stdout, new RegExp(`${DAY}\\t2 total\\t1 waiting`));
});

test('CLI error cases exit 2', async () => {
  const { dir, env } = setup();
  const badFile = join(dir, 'bad.json');
  writeFileSync(badFile, '{not json');

  const cases = [
    ['group', 'explain'],
    ['group', 'explain', '--day', '2099-01-01', '--file', badFile],
    ['group', 'explain', '--day', DAY, '--file', badFile],
    ['group', 'decide', '--day', DAY, '--status', 'invalid', '--numbers', '1'],
    ['group', 'decide', '--day', DAY, '--status', 'accepted', '--numbers', '99'],
    ['group', 'decide', '--day', '2099-01-01', '--status', 'accepted', '--numbers', '1'],
    ['group', 'proposals', '--day', '2099-01-01'],
    ['group', 'proposals', '--days', '--day', DAY],
    ['group', 'proposals', '--bogus'],
  ];
  for (const args of cases) {
    const r = await runBank(args, { env, input: '', stdinIsTerminal: false });
    assert.equal(r.status, 2, `${args.join(' ')}: expected 2, got ${r.status} (${r.stderr})`);
  }
});

test('CLI decide --numbers continues past failure, prints one result per number, and exits 2', async () => {
  const { bank, env } = setup();
  const guide = join(bank, 'groups', 'alpha', 'guide.md');
  mkdirSync(join(bank, 'groups', 'alpha'), { recursive: true });
  writeFileSync(guide, '# Alpha\n');

  recordProposalsWithRefs(DAY, [
    { group: 'alpha', op: 'edit', target: 'groups/alpha/guide.md', before: '- Missing line.', text: '- Won t apply.' },
  ], { bank, now: AT });

  const r = await runBank([
    'group', 'decide',
    '--day', DAY,
    '--status', 'accepted',
    '--numbers', '1,3,2',
    '--at', AT,
  ], { env });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /#1: accepted/);
  assert.match(r.stdout, /#2: accepted/);
  assert.match(r.stderr, /#3: error:/);

  const stored = readDayProposals(DAY, { bank });
  assert.equal(stored[0].decision.status, 'accepted');
  assert.equal(stored[1].decision.status, 'accepted');
  assert.equal(stored[2].decision.status, 'waiting');
});
