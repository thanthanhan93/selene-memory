import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, SCRIPT, snapshotTree } from '../../testkit.mjs';
import { spawnProc } from '../../testkit/proc.mjs';
import { cfg } from '../../infra/config.mjs';
import { readGroups } from '../../entity/group-memory.mjs';
import { proposalDayPath, readDayProposals } from '../../entity/learn-proposals.mjs';
import { readReceipt } from '../../entity/learn-receipt.mjs';
import { readEventsState, evRefFor, readEvidence } from '../../entity/owner-events.mjs';
import { today } from '../../infra/time.mjs';
import { checkData } from '../bank/check.mjs';
import { learnGroup, runLearn } from './learn.mjs';
import { parseModelSpec } from './learn-model.mjs';

const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
const NOW = Date.parse('2026-12-23T20:00:00.000Z');

/** @param {{ autoApply?: unknown }} [opts] */
function setup({ autoApply } = {}) {
  const base = tmp('group-learn-');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(dir, 'howto'), { recursive: true });
  const group = { repos: [repo], bots: [], ...(autoApply !== undefined ? { autoApply } : {}) };
  writeFileSync(join(dir, 'group.json'), JSON.stringify(group));
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- Run the smoke test before opening a PR.\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- Check the queue before a deploy.\n');
  writeFileSync(join(dir, 'cases.jsonl'), '');
  writeFileSync(join(dir, 'inbox.jsonl'), '');
  writeFileSync(join(bank, 'me.md'), '# How I work (me.md)\n\n- Keep replies short.\n');
  return { base, bank, repo, dir };
}

const msg = (repo, text, overrides = {}) => ({
  n: 1, ms: 1000, d: '2026-12-23T00:00', cli: 'claude', cwd: repo, before: '', msg: text, ...overrides,
});

const seedCursor = (bank, name = 'cds', { lastRunAt = '2026-12-23T00:00:00.000Z', runs = 3, cost = 0, pending = [] } = {}) => {
  const dir = join(bank, '.cache', 'group-learn');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ lastRunAt, cost, runs, pending }) + '\n');
};

const mkProposal = (id, target, text, overrides = {}) => ({
  id,
  kind: 'proposal',
  evidenceIds: [],
  reason: 'Lần sau agent sẽ làm đúng.',
  op: 'add',
  target,
  before: '',
  text,
  answers: ['yes', 'yes', 'yes', 'yes'],
  title: `Title ${id}`,
  situation: `Situation ${id}`,
  rule: `Rule ${id}`,
  recommendation: 'accept',
  ...overrides,
});

const askAll = async req => {
  if (req.model === scanModel) {
    return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Run smoke test first.' }), cost: 0.25 };
  }
  return {
    text: JSON.stringify({
      events: [
        { id: '1', pointIds: ['p1'] },
        { id: 'i1', pointIds: ['p2'] },
        { id: 'i2', pointIds: ['p3'] },
      ],
      points: [
        mkProposal('p1', 'guide', 'Run the smoke test first.'),
        mkProposal('p2', 'howto:ops.md', 'Do the smoke test before opening a PR.'),
        mkProposal('p3', 'me', 'Keep replies short.'),
      ],
      requests: [],
    }),
    cost: 0.25,
  };
};

const twoLineInbox = () => [
  JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }),
  JSON.stringify({ at: '2026-12-23T19:10:00.000Z', text: 'keep replies short' }),
].join('\n') + '\n';

test('learn persists explained waiting proposals even when autoApply is true, clears inbox and advances cursor', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  const guideBefore = readFileSync(join(dir, 'guide.md'), 'utf8');
  const howtoBefore = readFileSync(join(dir, 'howto', 'ops.md'), 'utf8');
  const meBefore = readFileSync(join(bank, 'me.md'), 'utf8');
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 3 });

  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test', { session: 's1', sourceEventId: 'e1' })],
  });
  assert.equal(res.error, undefined);
  assert.equal(res.cost, 0.5);
  assert.deepEqual(res.changed, []);
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideBefore);
  assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), howtoBefore);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), meBefore);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');

  const day = today(new Date(NOW));
  const proposals = readDayProposals(day, { bank });
  assert.equal(proposals.length, 3);
  assert.ok(proposals.every(p => p.decision.status === 'waiting'));
  assert.ok(proposals.every(p => typeof p.title === 'string' && p.recommendation === 'accept'));
  assert.deepEqual(proposals[0].answers, ['yes', 'yes', 'yes', 'yes']);
  assert.equal(proposals[0].targets[0].ownerWords, 'always run the smoke test');
  assert.equal(proposals[0].sources[0].sourceId, 'claude:s1:e1');

  const ref = evRefFor('claude:s1:e1');
  const evData = readEvidence(bank, ref);
  assert.equal(evData.msg, 'always run the smoke test');

  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(cursor.runs, 4);
});

test('learn --dry writes no proposal file, cursor, or receipt', async () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  const before = snapshotTree(bank);
  const out = [];
  const code = await runLearn(['--dry', '--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: s => out.push(s),
    ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(code, 0);
  assert.ok(!out.join('').includes('Receipt:'));
  assert.deepEqual(snapshotTree(bank), before);
});

test('runLearn writes durable receipt for empty and non-empty runs and orders proposals with me.md last', async () => {
  const base = tmp('group-learn-receipt-');
  const bank = join(base, 'bank');
  const repoA = join(base, 'repo-a');
  const repoB = join(base, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  for (const [name, repo] of [['beta', repoB], ['alpha', repoA]]) {
    const dir = join(bank, 'groups', name);
    mkdirSync(join(dir, 'howto'), { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [] }));
    writeFileSync(join(dir, 'guide.md'), '# Guide\n');
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 1 });
  }
  writeFileSync(join(bank, 'me.md'), '# Me\n');
  const day = today(new Date(NOW));

  // Valid empty receipt
  const emptyOut = [];
  const emptyCode = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank, out: s => emptyOut.push(s), reader: () => [], ask: async () => { throw new Error('should not call'); },
  });
  assert.equal(emptyCode, 0);
  const emptyMatch = /Receipt: (.+)/.exec(emptyOut.join(''));
  assert.ok(emptyMatch);
  const emptyRunId = emptyMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const emptyReceipt = readReceipt(day, emptyRunId, bank);
  assert.equal(emptyReceipt.ok, true);
  assert.deepEqual(emptyReceipt.groups.map(g => g.created), [[], []]);
  assert.equal(readReceipt(day, 'nonexistent', bank), null);

  // Non-empty run with proposals + me.md ordered last
  const out = [];
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: s => out.push(s),
    reader: ({ inGroup }) => {
      if (inGroup(repoA)) return [msg(repoA, 'alpha rule', { session: 'sa', sourceEventId: 'ea' })];
      if (inGroup(repoB)) return [msg(repoB, 'beta rule', { session: 'sb', sourceEventId: 'eb' })];
      return [];
    },
    ask: async req => {
      if (req.model === scanModel) {
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'rule' }), cost: 0 };
      }
      const isAlpha = req.input.includes('alpha rule');
      const g = isAlpha ? 'alpha' : 'beta';
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['pMe', 'pGuide'] }],
          points: [
            mkProposal('pMe', 'me', `${g} me rule.`),
            mkProposal('pGuide', 'guide', `${g} guide rule.`),
          ],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(code, 0);
  const proposals = readDayProposals(day, { bank });
  assert.equal(proposals.length, 4);
  assert.ok(proposals.every(p => p.decision.status === 'waiting' && p.title && p.recommendation === 'accept'));
  assert.deepEqual(
    proposals.map(p => [p.targets[0].group, p.targets[0].target]).sort(),
    [
      ['alpha', 'groups/alpha/guide.md'],
      ['alpha', 'me.md'],
      ['beta', 'groups/beta/guide.md'],
      ['beta', 'me.md'],
    ],
  );
  assert.equal(existsSync(proposalDayPath(day, bank)), true);
  assert.deepEqual(readGroups(bank).map(g => g.name), ['alpha', 'beta']);

  const origBank = process.env.MEMORY_BANK;
  process.env.MEMORY_BANK = bank;
  try {
    const check = checkData();
    assert.ok(!check.bad.some(e => e.includes('groups/learn')), check.bad.join('\n'));
  } finally {
    process.env.MEMORY_BANK = origBank;
  }

  // Resume includes previouslyCommitted waiting proposals
  const resumeOut = [];
  const resumeCode = await runLearn(['--now', new Date(NOW + 60000).toISOString(), '--since', new Date(NOW).toISOString()], {
    bank, out: s => resumeOut.push(s), reader: () => [], ask: async () => { throw new Error('should not call'); },
  });
  assert.equal(resumeCode, 0);
  const resumeMatch = /Receipt: (.+)/.exec(resumeOut.join(''));
  assert.ok(resumeMatch);
  const resumeRunId = resumeMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const resumeReceipt = readReceipt(day, resumeRunId, bank);
  assert.equal(resumeReceipt.groups.find(g => g.group === 'alpha').previouslyCommitted.length, 2);
});

test('partial group failure keeps successful group committed and retries failed group', async () => {
  const base = tmp('group-learn-partial-');
  const bank = join(base, 'bank');
  const repoA = join(base, 'repo-a');
  const repoB = join(base, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  for (const [name, repo] of [['alpha', repoA], ['beta', repoB]]) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  }
  const origErr = console.error;
  console.error = () => {};
  let code;
  try {
    code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
      bank,
      out: () => {},
      reader: ({ inGroup }) => {
        if (inGroup(repoA)) return [msg(repoA, 'alpha ok', { session: 'sa', sourceEventId: 'ea' })];
        if (inGroup(repoB)) return [msg(repoB, 'beta boom', { session: 'sb', sourceEventId: 'eb' })];
        return [];
      },
      ask: async req => {
        if (req.input.includes('beta boom')) throw new Error('model crashed');
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'ok' }), cost: 0 };
        return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Alpha rule.')], requests: [] }), cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(code, 1);
  const state = readEventsState(bank);
  assert.equal(state.events['claude:sa:ea'].groups.alpha.state, 'applied');
  assert.equal(state.events['claude:sb:eb'].groups.beta.state, 'failed');
  const alphaCursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'alpha.json'), 'utf8'));
  const betaCursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'beta.json'), 'utf8'));
  assert.equal(alphaCursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(betaCursor.lastRunAt, '2026-12-23T00:00:00.000Z');
});

test('failed validation after retries reports unprocessed and holds cursor without skipping lesson', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 2 });
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW,
      reader: () => [msg(repo, 'important rule', { session: 's1', sourceEventId: 'e1' })],
      ask: async () => ({ text: 'not valid ndjson', cost: 0 }),
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.error, undefined);
  assert.match(res.report, /unprocessed scan line; cursor not advanced/);
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, '2026-12-23T00:00:00.000Z');
  assert.equal(cursor.seen.length, 0);
  const state = readEventsState(bank);
  assert.equal(state.events['claude:s1:e1'].groups.cds.state, 'failed');
  assert.equal(state.events['claude:s1:e1'].groups.cds.errorCode, 'scan_unprocessed');
});

test('CLI --group with unknown name exits 2 and stub agy failures exit 1 without falling back', async t => {
  const base = tmp('group-learn-cli-');
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const stubs = join(base, 'stubs');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(bank, 'groups', 'cds'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(stubs, { recursive: true });
  writeFileSync(join(bank, 'groups', 'cds', 'group.json'), JSON.stringify({ repos: [repo], bots: [] }));
  writeFileSync(join(bank, 'groups', 'cds', 'guide.md'), '# Guide\n');
  writeFileSync(join(bank, 'groups', 'cds', 'cases.jsonl'), '');
  writeFileSync(join(bank, 'groups', 'cds', 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check first' }) + '\n');

  const env = { ...process.env, HOME: home, MEMORY_BANK: bank, PATH: `${stubs}:${process.env.PATH || ''}`, BANK_GROUP_LEARN_SCAN_MODEL: 'claude:sonnet', BANK_GROUP_LEARN_SORT_MODEL: 'agy:gemini-helium-medium' };
  const unknown = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'missing'], { env, cwd: repo, t }).done;
  assert.equal(unknown.code, 2);

  const claudeMarker = join(base, 'claude-called');
  writeFileSync(join(stubs, 'claude'), `#!/bin/sh\ntouch ${JSON.stringify(claudeMarker)}\nexit 99\n`);
  chmodSync(join(stubs, 'claude'), 0o755);
  writeFileSync(join(stubs, 'agy'), `#!${process.execPath}\nconst fs=require('node:fs');fs.readFileSync(0);process.stderr.write('boom');process.exit(2);\n`);
  chmodSync(join(stubs, 'agy'), 0o755);
  const before = snapshotTree(join(bank, 'groups'));
  const failRes = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env, cwd: repo, t }).done;
  assert.equal(failRes.code, 1);
  assert.equal(existsSync(claudeMarker), false);
  assert.deepEqual(snapshotTree(join(bank, 'groups')), before);
});

test('evidence file under .cache/owner-evidence is written with mode 0o600', async () => {
  const { bank, repo } = setup();
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [msg(repo, 'private owner note', { session: 's9', sourceEventId: 'e9' })],
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '' }), cost: 0 }),
  });
  assert.equal(res.error, undefined);
  const ref = evRefFor('claude:s9:e9');
  const file = join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
