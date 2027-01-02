import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, SCRIPT, snapshotTree } from '../../testkit.ts';
import { spawnProc } from '../../testkit/proc.ts';
import { cfg } from '../../infra/config.ts';
import { readCases, readGroups, dropLesson } from '../../entity/group-memory.ts';
import { applyDecisionsBatch } from '../../entity/learn-decisions.ts';
import { createHash } from 'node:crypto';
import { attachPendingSince, legacyMessageFingerprints, messageFingerprint } from '../../entity/learn-cursor.ts';
import { readOwnerMessages } from '../../entity/owner-messages.ts';
import { hydrateProposal, proposalDayPath, readDayProposals, recordProposalsWithRefs } from '../../entity/learn-proposals.ts';
import { learnDay } from '../../../plugin/lib/learn.ts';
import { readReceipt } from '../../entity/learn-receipt.ts';
import { readEventsState, evRefFor, readEvidence, storeEvidence } from '../../entity/owner-events.ts';
import { readIncidents } from '../../entity/learn-incidents.ts';
import { cacheRoot } from '../../entity/cache.ts';
import { lockToken, releaseLock, takeLock } from '../../infra/lock.ts';
import { today } from '../../infra/time.ts';
import { checkData } from '../bank/check.ts';
import { learnGroup, runLearn } from './learn.ts';
import { runReport } from './report.ts';
import { parseModelSpec, type AskInput, type LearnMessage } from './learn-model.ts';

const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
const NOW = Date.parse('2026-12-23T20:00:00.000Z');

function setup({ autoApply }: { autoApply?: unknown } = {}) {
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

const msg = (repo: string, text: string, overrides: Partial<LearnMessage> = {}): LearnMessage => ({
  n: 1, ms: 1000, d: '2026-12-23T00:00', cli: 'claude', cwd: repo, before: '', msg: text, ...overrides,
});

const seedCursor = (bank: string, name: string = 'cds', { lastRunAt = '2026-12-23T00:00:00.000Z', runs = 3, cost = 0, pending = [], seen = [] }: { lastRunAt?: string; runs?: number; cost?: number; pending?: unknown[]; seen?: string[] } = {}) => {
  const dir = join(bank, '.cache', 'group-learn');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ lastRunAt, cost, runs, pending, seen }) + '\n');
};

const mkProposal = (id: string, target: string, text: string, overrides: Record<string, unknown> = {}) => ({
  id,
  kind: 'proposal',
  evidenceIds: [],
  reason: 'Lần sau agent sẽ làm đúng.',
  op: 'add',
  target,
  before: '',
  text,
  section: 'Rules',
  answers: ['yes', 'yes', 'yes', 'yes'],
  title: `Title ${id}`,
  situation: `Situation ${id}`,
  rule: `Rule ${id}`,
  recommendation: 'accept',
  ...overrides,
});

const scanIds = (input: string): string[] => [...input.matchAll(/^\{"id":"([^"]+)"/gm)].map(m => m[1]);
const askAll = async (req: AskInput) => {
  if (req.model === scanModel) {
    return {
      text: scanIds(req.input).map(id => JSON.stringify({ id, result: 'keep', reason: 'Run smoke test first.', pages: ['ops.md'], repos: [] })).join('\n'),
      cost: 0.25,
    };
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
        mkProposal('p3', 'me', 'Use short sentences.'),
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
  assert.equal(proposals[0].targets[0].ownerWords, '');
  assert.equal(proposals[0].sources[0].sourceId, 'claude:s1:e1');

  const ref = evRefFor('claude:s1:e1');
  assert.equal(proposals[0].sources[0].evidenceRef, ref);
  const hydrated = hydrateProposal(proposals[0], bank);
  assert.equal(hydrated.targets[0].ownerWords, 'always run the smoke test');
  assert.equal(hydrated.sources[0].ownerWords, 'always run the smoke test');
  const evData = readEvidence(bank, ref);
  assert.ok(evData);
  assert.equal(evData.msg, 'always run the smoke test');

  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(cursor.runs, 4);
});

test('learn --dry writes no proposal file, cursor, or receipt', async () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  const before = snapshotTree(bank);
  const out: string[] = [];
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

  const emptyOut: string[] = [];
  const emptyCode = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank, out: s => emptyOut.push(s), reader: () => [], ask: async () => { throw new Error('should not call'); },
  });
  assert.equal(emptyCode, 0);
  const emptyMatch = /Receipt: (.+)/.exec(emptyOut.join(''));
  assert.ok(emptyMatch);
  const emptyRunId = emptyMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const emptyReceipt = readReceipt(day, emptyRunId, bank);
  assert.equal(emptyReceipt.ok, true);
  assert.deepEqual(emptyReceipt.groups.map((g: { created: unknown }) => g.created), [[], []]);
  assert.equal(readReceipt(day, 'nonexistent', bank), null);

  const out: string[] = [];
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
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'rule', pages: [], repos: [] }), cost: 0 };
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

  const resumeOut: string[] = [];
  const resumeCode = await runLearn(['--now', new Date(NOW + 60000).toISOString(), '--since', new Date(NOW).toISOString()], {
    bank, out: s => resumeOut.push(s), reader: () => [], ask: async () => { throw new Error('should not call'); },
  });
  assert.equal(resumeCode, 0);
  const resumeMatch = /Receipt: (.+)/.exec(resumeOut.join(''));
  assert.ok(resumeMatch);
  const resumeRunId = resumeMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const resumeReceipt = readReceipt(day, resumeRunId, bank);
  const alphaReceipt = resumeReceipt.groups.find((g: { group: string }) => g.group === 'alpha');
  assert.ok(alphaReceipt);
  assert.equal(alphaReceipt.previouslyCommitted.length, 3);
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
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'ok', pages: [], repos: [] }), cost: 0 };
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

  const env = { ...process.env, HOME: home, MEMORY_BANK: bank, PATH: `${stubs}:${process.env.PATH || ''}`, BANK_GROUP_LEARN_SCAN_MODEL: 'agy:gemini-helium-medium', BANK_GROUP_LEARN_SORT_MODEL: 'agy:gemini-helium-medium' };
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
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
  });
  assert.equal(res.error, undefined);
  const ref = evRefFor('claude:s9:e9');
  const file = join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('learnGroup preserves previouslyCommitted on catch and runLearn records res.error in receipt', async () => {
  const { bank, repo } = setup();
  const day = today(new Date(NOW));
  recordProposalsWithRefs(day, [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/guide.md',
    before: '',
    text: '- Existing waiting rule.',
    ownerWords: 'existing',
    agentReply: '',
  }], { bank, now: new Date(NOW).toISOString() });

  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      reader: () => [msg(repo, 'boom', { session: 's1', sourceEventId: 'e1' })],
      ask: async () => { throw new Error('boom specific error'); },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.error, 'boom specific error');
  assert.deepEqual(res.previouslyCommitted, [{ day, number: 1 }]);

  const out: string[] = [];
  console.error = () => {};
  let code;
  try {
    code = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '0'], {
      bank,
      out: s => out.push(s),
      reader: () => [msg(repo, 'boom', { session: 's1', sourceEventId: 'e1' })],
      ask: async () => { throw new Error('specific receipt failure'); },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(code, 1);
  const match = /Receipt: (.+)/.exec(out.join(''));
  assert.ok(match);
  const runId = match[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const receipt = readReceipt(day, runId, bank);
  assert.equal(receipt.groups[0].status, 'error');
  assert.deepEqual(receipt.groups[0].errors, ['specific receipt failure']);
});

test('recordGroupEventStates and linkedItemOutcome record actual unprocessedSort errorCode', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  const linkedLine = JSON.stringify({
    at: new Date(NOW - 500).toISOString(),
    text: 'linked sort fail',
    source: 'inbox',
    sourceEventId: 'inbox:sort-err',
    provenance: 'owner',
    sourceLink: { sourceId: 'claude:ses-se:u1' },
  });
  writeFileSync(join(dir, 'inbox.jsonl'), linkedLine + '\n');
  const chatMsg = msg(repo, 'chat owner words', {
    session: 'ses-se', sourceEventId: 'u1', sourceId: 'claude:ses-se:u1', at: new Date(NOW - 1000).toISOString(),
  });
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW,
      reader: () => [chatMsg],
      ask: async req => {
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'rule', pages: [], repos: [] }), cost: 0 };
        return { text: 'not json sort output', cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), linkedLine + '\n');
  const state = readEventsState(bank);
  assert.equal(state.events['claude:ses-se:u1'].groups.cds.state, 'failed');
  assert.equal(state.events['claude:ses-se:u1'].groups.cds.errorCode, 'validation_failed');
  assert.equal(state.events['inbox:unknown:inbox:sort-err'].groups.cds.state, 'failed');
  assert.equal(state.events['inbox:unknown:inbox:sort-err'].groups.cds.errorCode, 'validation_failed');
});

test('sourceLink deduplicates inbox item, retains on scan/sort fail, and clears on retry', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const linkedLine = JSON.stringify({
    at: new Date(NOW - 500).toISOString(),
    text: 'different summary text',
    source: 'inbox',
    sourceEventId: 'inbox:link-retry',
    provenance: 'owner',
    sourceLink: { sourceId: 'claude:ses-retry:u1' },
  });
  writeFileSync(join(dir, 'inbox.jsonl'), linkedLine + '\n');
  const chatMsg = msg(repo, 'chat owner words', {
    session: 'ses-retry', sourceEventId: 'u1', sourceId: 'claude:ses-retry:u1', at: new Date(NOW - 1000).toISOString(),
  });
  const origErr = console.error;
  console.error = () => {};
  try {
    const scanFail = await learnGroup({
      name: 'cds', bank, nowMs: NOW, reader: () => [chatMsg],
      ask: async () => ({ text: 'bad ndjson', cost: 0 }),
    });
    assert.equal(scanFail.error, undefined);
    assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), linkedLine + '\n');
    const s1 = readEventsState(bank);
    assert.equal(s1.events['inbox:unknown:inbox:link-retry'].groups.cds.errorCode, 'scan_unprocessed');

    let sortInput = '';
    const ok = await learnGroup({
      name: 'cds', bank, nowMs: NOW + 1000, reader: () => [chatMsg],
      ask: async req => {
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Retry lesson.', pages: [], repos: [] }), cost: 0 };
        sortInput = req.input;
        return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Retry lesson.')], requests: [] }), cost: 0 };
      },
    });
    assert.equal(ok.error, undefined);
    assert.equal(sortInput.includes('different summary text'), false);
    assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '');
    const s2 = readEventsState(bank);
    assert.equal(s2.events['claude:ses-retry:u1'].groups.cds.state, 'applied');
    assert.equal(s2.events['inbox:unknown:inbox:link-retry'].groups.cds.state, 'skipped');
  } finally {
    console.error = origErr;
  }
});

test('events-state.json privacy canary never leaks raw message/reply text and messageFingerprint distinguishes equal msgs', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const canary = 'SM44_PRIVATE_CANARY_TOKEN_991122';
  const m = msg(repo, `owner ${canary}`, {
    before: `reply ${canary}`, session: 'ses-c', sourceEventId: 'c1', sourceId: 'claude:ses-c:c1',
  });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [m],
    ask: async req => req.model === scanModel
      ? { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Redacted lesson.', pages: [], repos: [] }), cost: 0 }
      : { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Redacted lesson.')], requests: [] }), cost: 0 },
  });
  assert.equal(res.error, undefined);
  const stateRaw = readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8');
  const cursorRaw = readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8');
  assert.equal(stateRaw.includes(canary), false);
  assert.equal(cursorRaw.includes(canary), false);

  const at = Date.parse('2026-12-23T19:59:20.000Z');
  const a = { cli: 'claude', sid: 's1', ms: at, msg: 'same text', sourceEventId: 'e1' };
  const b = { cli: 'claude', sid: 's2', ms: at, msg: 'same text', sourceEventId: 'e2' };
  const c = { cli: 'claude', sid: 's1', ms: at + 5000, msg: 'same text', sourceEventId: 'e3' };
  assert.equal(messageFingerprint(a), messageFingerprint(b));
  assert.notEqual(messageFingerprint(a), messageFingerprint(c));
  const untimedA = { cli: 'claude', sid: 's1', ms: 0, msg: 'same text', sourceEventId: 'e1' };
  const untimedB = { cli: 'claude', sid: 's1', ms: 0, msg: 'same text', sourceEventId: 'e2' };
  assert.notEqual(messageFingerprint(untimedA), messageFingerprint(untimedB));
});

test('a message already seen under the earlier fingerprint formula stays seen after upgrade', async () => {
  const { bank, repo } = setup();
  const legacyHash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
  const m = msg(repo, 'legacy seen rule', { n: 1, ms: NOW - 2000, cli: 'claude', sid: 's-file', session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1' });
  const legacy = legacyHash('claude', 's-file', 'e1', String(m.ms), m.msg);
  assert.deepEqual(legacyMessageFingerprints(m), [legacy]);
  assert.deepEqual(
    legacyMessageFingerprints({ cli: 'claude', sid: 's1', ms: 1, msg: 'x', sourceId: 'claude:s1:e9' }),
    [legacyHash('claude', 's1', 'claude:s1:e9', '1', 'x')],
  );
  assert.deepEqual(
    legacyMessageFingerprints({ cli: 'claude', sid: 's1', ms: 1, msg: 'x' }),
    [legacyHash('claude', 's1', '1', 'x')],
  );
  assert.notEqual(messageFingerprint(m), legacy);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1, seen: [legacy] });
  let scanInput: string | null = null;
  await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [m],
    ask: async req => {
      scanInput = req.input;
      return { text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 };
    },
  });
  assert.equal(scanInput, null);
});

test('a message already seen under a symlink profile legacy fingerprint stays seen via the canonical path', async () => {
  const { bank, repo } = setup();
  const legacyHash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
  const aliasSid = '/orca/claude-profiles/work1/home/projects/p/s.jsonl';
  const m = msg(repo, 'legacy symlink rule', {
    n: 1, ms: NOW - 2000, cli: 'claude', sid: '/real/projects/p/s.jsonl', legacySids: [aliasSid],
    session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1',
  });
  const legacyFromAlias = legacyHash('claude', aliasSid, 'e1', String(m.ms), m.msg);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1, seen: [legacyFromAlias] });
  let scanInput: string | null = null;
  await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [m],
    ask: async req => {
      scanInput = req.input;
      return { text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 };
    },
  });
  assert.equal(scanInput, null);
});

test('attachPendingSince preserves parent retry floor when recovered parent exposes a failing child', () => {
  const T0 = '2026-12-23T08:00:00.000Z';
  const T1 = '2026-12-23T10:00:00.000Z';
  const prevPending = [
    { cli: 'claude', sid: '/data/claude-profiles', cwd: '', reason: 'EACCES', since: T0 },
  ];
  const issues = [
    { cli: 'claude', sid: '/data/claude-profiles/work/home/projects/p/s.jsonl', cwd: '', reason: 'EACCES' },
    { cli: 'claude', sid: '/data/claude-profiles-other/p/s.jsonl', cwd: '', reason: 'EACCES' },
  ];
  const attached = attachPendingSince(issues, prevPending, T1);
  assert.equal(attached[0].since, T0);
  assert.equal(attached[1].since, T1);
});

test('attachPendingSince preserves issue.since when failing child sid is not a path descendant', () => {
  const T0 = '2026-12-23T08:00:00.000Z';
  const T1 = '2026-12-23T10:00:00.000Z';
  const prevPending = [
    { cli: 'opencode', sid: '/data/opencode.db', cwd: '', reason: 'corrupt', since: T0 },
    { cli: 'agy', sid: '/data/agy-sessions', cwd: '', reason: 'EACCES', since: T0 },
  ];
  const issues = [
    { cli: 'opencode', sid: 'ses_child', cwd: '/repo', reason: 'message parse failed', since: T0 },
    { cli: 'agy', sid: 'c_child', cwd: '/repo', reason: 'transcript not found', since: T0 },
    { cli: 'agy', sid: 'c_new', cwd: '/repo', reason: 'transcript not found' },
  ];
  const attached = attachPendingSince(issues, prevPending, T1);
  assert.equal(attached[0].since, T0);
  assert.equal(attached[1].since, T0);
  assert.equal(attached[2].since, T1);
});

test('a real learn run prunes old unused message copies while keeping copies used by proposals and fresh ones; dry run deletes nothing', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const DAY = 86400000;
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [
      msg(repo, 'first owner note', { n: 1, session: 's1', sourceEventId: 'e1' }),
      msg(repo, 'second owner note', { n: 2, session: 's2', sourceEventId: 'e2' }),
    ],
    ask: async req => {
      if (req.model === scanModel) {
        return { text: '{"id":"1","result":"keep","reason":"first","pages":[],"repos":[]}\n{"id":"2","result":"keep","reason":"second","pages":[],"repos":[]}', cost: 0 };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }, { id: '2', pointIds: ['p2'] }],
          points: [mkProposal('p1', 'guide', 'First rule.'), mkProposal('p2', 'guide', 'Second rule.')],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  const day = today(new Date(NOW));
  const proposals = readDayProposals(day, { bank });
  assert.equal(proposals.length, 2);
  const evFile = (ref: string) => join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`);
  const waitingRef = proposals[0].sources[0].evidenceRef as string;
  const rejectedRef = proposals[1].sources[0].evidenceRef as string;
  assert.equal(applyDecisionsBatch(day, { numbers: [proposals[1].number], status: 'rejected', at: new Date(NOW + 1000).toISOString() }, { bank }).ok, true);

  const oldUnusedRef = storeEvidence(bank, 'claude:s:unused-old', { msg: 'old unused copy' });
  const freshRef = storeEvidence(bank, 'claude:s:unused-fresh', { msg: 'fresh unused copy' });
  const old = new Date(NOW - 31 * DAY);
  const now = new Date(NOW);
  for (const ref of [waitingRef, rejectedRef, oldUnusedRef]) utimesSync(evFile(ref), old, old);
  utimesSync(evFile(freshRef), now, now);

  const dryRes = await learnGroup({ name: 'cds', bank, dry: true, nowMs: NOW + 2000, reader: () => [], ask: async () => ({ text: '', cost: 0 }) });
  assert.equal(dryRes.error, undefined);
  assert.equal(existsSync(evFile(oldUnusedRef)), true);

  const realRes = await learnGroup({ name: 'cds', bank, nowMs: NOW + 3000, reader: () => [], ask: async () => ({ text: '', cost: 0 }) });
  assert.equal(realRes.error, undefined);
  assert.equal(existsSync(evFile(oldUnusedRef)), false);
  assert.equal(existsSync(evFile(waitingRef)), true);
  assert.equal(existsSync(evFile(rejectedRef)), true);
  assert.equal(existsSync(evFile(freshRef)), true);
});

test('learnGroup records repeatChecked only for a correction checked against an accepted rule', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/guide.md',
    before: '',
    text: '- Run the smoke test before opening a PR.',
    ownerWords: '',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  const askPoint = (point: unknown) => async (req: AskInput) => {
    if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat smoke test', pages: [], repos: [] }), cost: 0 };
    return {
      text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [point], requests: [] }),
      cost: 0,
    };
  };
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: askPoint({ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'not a lesson' }),
    reader: () => [msg(repo, 'drop this line', { session: 's1', sourceEventId: 'e1' })],
  });
  assert.equal(res.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s1:e1'].groups.cds.repeatChecked, undefined);

  const res2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: null, evidenceIds: [], reason: 'repeat smoke test' }),
    reader: () => [msg(repo, 'another repeat', { session: 's2', sourceEventId: 'e2' })],
  });
  assert.equal(res2.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s2:e2'].groups.cds.repeatChecked, undefined);

  const res3 = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(repo, 'you forgot the smoke test', { session: 's3', sourceEventId: 'e3', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(res3.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s3:e3'].groups.cds.repeatChecked, true);
  assert.equal(readEventsState(bank).events['claude:s3:e3'].groups.cds.eventAt, '2026-12-23T10:00:00.000Z');
});

test('message copy pruning waits for the proposal lock before collecting references and deleting', async () => {
  const { bank } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const DAY = 86400000;
  const oldUnused = storeEvidence(bank, 'claude:s:locked-old', { msg: 'old copy without a reference yet' });
  const evFile = join(bank, '.cache', 'owner-evidence', `${oldUnused.slice(3)}.json`);
  const old = new Date(NOW - 31 * DAY);
  utimesSync(evFile, old, old);

  const lockDir = join(cacheRoot(bank), 'learn-proposals');
  const prevWait = process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS;
  const prevPoll = process.env.BANK_GROUP_INBOX_LOCK_POLL_MS;
  process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS = '80';
  process.env.BANK_GROUP_INBOX_LOCK_POLL_MS = '10';
  const errors: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.join(' ')); };
  try {
    assert.equal(takeLock(lockDir, Date.now(), process.pid), true);
    const held = lockToken(lockDir);
    try {
      const res = await learnGroup({ name: 'cds', bank, nowMs: NOW, reader: () => [], ask: async () => ({ text: '', cost: 0 }) });
      assert.equal(res.error, undefined);
    } finally {
      releaseLock(lockDir, held);
    }
    assert.equal(existsSync(evFile), true);
    assert.ok(errors.some(e => e.includes('prune message copies')), errors.join('; '));
  } finally {
    console.error = origErr;
    if (prevWait === undefined) delete process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS;
    else process.env.BANK_GROUP_INBOX_LOCK_WAIT_MS = prevWait;
    if (prevPoll === undefined) delete process.env.BANK_GROUP_INBOX_LOCK_POLL_MS;
    else process.env.BANK_GROUP_INBOX_LOCK_POLL_MS = prevPoll;
  }
  const res2 = await learnGroup({ name: 'cds', bank, nowMs: NOW, reader: () => [], ask: async () => ({ text: '', cost: 0 }) });
  assert.equal(res2.error, undefined);
  assert.equal(existsSync(evFile), false);
});

test('repeat rule ids on me.md keep the file line numbers when me.md starts with a blank line', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  writeFileSync(join(bank, 'me.md'), '\n# How I work (me.md)\n\n- Keep replies short.\n');
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    targets: [{ group: 'cds', target: 'me.md', before: '', text: '- Keep replies short.', ownerWords: '', agentReply: '' }],
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  let sortInput = '';
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: Date.parse('2026-12-21T00:00:00.000Z'),
    reader: () => [msg(repo, 'keep it short', { session: 's1', sourceEventId: 'e1', at: '2026-12-21T10:00:00.000Z' })],
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'kept repeating short replies', pages: [], repos: [] }), cost: 0 };
      sortInput = req.input;
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['r1'] }],
          points: [{ id: 'r1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: 'me#L4', evidenceIds: [], reason: 'Keep replies short.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  assert.ok(sortInput.includes('[me#L4] - Keep replies short.'), sortInput);
  const incidents = readIncidents(bank);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].target, 'me.md');
  assert.equal(incidents[0].sourceId, 'claude:s1:e1');
});

test('two correction events linked to one repeat point record one incident per source', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/guide.md',
    before: '',
    text: '- Run the smoke test before opening a PR.',
    ownerWords: 'always run smoke test',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  const msgs: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, session: 's1', sourceEventId: 'e1', at: '2026-12-21T10:00:00.000Z', ms: Date.parse('2026-12-21T10:00:00.000Z'), d: '2026-12-21T10:00:00.000Z', before: 'I opened the PR.', msg: 'You forgot the smoke test again.' },
    { n: 2, cli: 'claude', cwd: repo, session: 's1', sourceEventId: 'e2', at: '2026-12-21T11:00:00.000Z', ms: Date.parse('2026-12-21T11:00:00.000Z'), d: '2026-12-21T11:00:00.000Z', before: 'I opened it again.', msg: 'Smoke test missing again.' },
  ];
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: Date.parse('2026-12-21T00:00:00.000Z'),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) return { text: '{"id":"1","result":"keep","reason":"repeat smoke test","pages":[],"repos":[]}\n{"id":"2","result":"keep","reason":"repeat smoke test","pages":[],"repos":[]}', cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['r1'] }, { id: '2', pointIds: ['r1'] }],
          points: [{ id: 'r1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  const incidents = readIncidents(bank);
  assert.equal(incidents.length, 2);
  assert.deepEqual(incidents.map(i => i.sourceId).sort(), ['claude:s1:e1', 'claude:s1:e2']);
  assert.deepEqual(incidents.map(i => i.eventAt).sort(), ['2026-12-21T10:00:00.000Z', '2026-12-21T11:00:00.000Z']);
});

test('mirrored event across two groups sharing a bot is scanned once', async () => {
  const base = tmp('learn-shared-scan-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 1 });
  }
  const shared = msg(bot, 'shared rule', { session: 'ss', sourceEventId: 'e4', sourceId: 'claude:ss:e4' });
  let scanCalls = 0;
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank, out: () => {}, reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) {
        scanCalls++;
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Shared.', pages: [], repos: [] }), cost: 0 };
      }
      return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Shared.')], requests: [] }), cost: 0 };
    },
  });
  assert.equal(code, 0);
  assert.equal(scanCalls, 1);
});

test('two groups sharing a bot offer both topic lists and repos to one scan and each sort reads only its own page', async () => {
  const base = tmp('learn-shared-pages-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  const repoAlpha = join(base, 'repo-alpha');
  const repoBeta = join(base, 'repo-beta');
  for (const dir of [bot, repoAlpha, repoBeta]) mkdirSync(dir, { recursive: true });
  for (const [name, repo, page, guideLine, rule] of [
    ['alpha', repoAlpha, 'alpha.md', '- When running alpha tasks, read `alpha.md`.', 'Alpha page rule ALPHA_PAGE_11.'],
    ['beta', repoBeta, 'beta.md', '- When running beta tasks, read `beta.md`.', 'Beta page rule BETA_PAGE_12.'],
  ]) {
    const dir = join(bank, 'groups', name);
    mkdirSync(join(dir, 'howto'), { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n\n${guideLine}\n`);
    writeFileSync(join(dir, 'howto', page), `# ${name} page\n\n- ${rule}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 1 });
  }
  const shared = msg(bot, 'check queue before deploy', { session: 'ss', sourceEventId: 'e5', sourceId: 'claude:ss:e5' });
  const scanInputs: string[] = [];
  const sortInputs: Record<string, string> = {};
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank, out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) {
        scanInputs.push(req.input);
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Shared.', pages: ['beta.md'], repos: ['repo-beta'] }), cost: 0 };
      }
      sortInputs[req.input.includes('# guide.md\n# alpha') ? 'alpha' : 'beta'] = req.input;
      return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Shared.')], requests: [] }), cost: 0 };
    },
  });
  assert.equal(code, 0);
  assert.equal(scanInputs.length, 1);
  assert.ok(scanInputs[0].includes('- When running alpha tasks, read `alpha.md`.'), scanInputs[0]);
  assert.ok(scanInputs[0].includes('- When running beta tasks, read `beta.md`.'), scanInputs[0]);
  assert.ok(scanInputs[0].includes('repo-alpha') && scanInputs[0].includes('repo-beta'), scanInputs[0]);
  assert.equal(sortInputs.alpha.includes('BETA_PAGE_12'), false);
  assert.equal(sortInputs.beta.includes('BETA_PAGE_12'), true);
});

test('two groups sharing a bot with different guide lines for the same filename and a fallback bare name offer all entries to scan', async () => {
  const base = tmp('learn-shared-same-page-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  const repoAlpha = join(base, 'repo-alpha');
  const repoBeta = join(base, 'repo-beta');
  for (const dir of [bot, repoAlpha, repoBeta]) mkdirSync(dir, { recursive: true });
  for (const [name, repo, guideBody, pages] of [
    ['alpha', repoAlpha, '# alpha\n\n- Alpha ops work, read `ops.md`.\n', { 'ops.md': '# alpha ops\n\n- ALPHA_OPS_1.\n', 'alpha-only.md': '# alpha only\n\n- ALPHA_ONLY_1.\n' }],
    ['beta', repoBeta, '# beta\n\n- Beta ops work, read `ops.md`.\n', { 'ops.md': '# beta ops\n\n- BETA_OPS_2.\n' }],
  ] as const) {
    const dir = join(bank, 'groups', name);
    mkdirSync(join(dir, 'howto'), { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), guideBody);
    for (const [file, body] of Object.entries(pages)) writeFileSync(join(dir, 'howto', file), body);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 1 });
  }
  const shared = msg(bot, 'check ops and alpha only', { session: 'ss', sourceEventId: 'e6', sourceId: 'claude:ss:e6' });
  const scanInputs: string[] = [];
  const sortInputs: Record<string, string> = {};
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank, out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) {
        scanInputs.push(req.input);
        return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Shared.', pages: ['ops.md', 'alpha-only.md'], repos: [] }), cost: 0 };
      }
      sortInputs[req.input.includes('# guide.md\n# alpha') ? 'alpha' : 'beta'] = req.input;
      return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Shared.')], requests: [] }), cost: 0 };
    },
  });
  assert.equal(code, 0);
  assert.equal(scanInputs.length, 1);
  assert.ok(scanInputs[0].includes('- Alpha ops work, read `ops.md`.'), scanInputs[0]);
  assert.ok(scanInputs[0].includes('- Beta ops work, read `ops.md`.'), scanInputs[0]);
  assert.ok(scanInputs[0].includes('- alpha-only.md'), scanInputs[0]);
  assert.equal(sortInputs.alpha.includes('ALPHA_ONLY_1'), true);
  assert.equal(sortInputs.beta.includes('ALPHA_ONLY_1'), false);
});

test('shared-bot message about another group yields no proposal for the wrong group and a global rule yields one me.md proposal', async () => {
  const base = tmp('learn-shared-group-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
  }
  writeFileSync(join(bank, 'me.md'), '# Me\n');
  const shared = msg(bot, 'beta only rule', { session: 'ss', sourceEventId: 'e9', sourceId: 'claude:ss:e9', ms: NOW - 2000 });
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Shared.', pages: [], repos: [] }), cost: 0 };
      if (req.input.includes('# guide.md\n# alpha')) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'other_group', group: 'beta', evidenceIds: [], reason: 'Thuộc nhóm beta.' }],
            requests: [],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [mkProposal('p1', 'me', 'Apply to every repo.')],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(code, 0);
  const stored = readDayProposals(today(new Date(NOW)), { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets[0].target, 'me.md');
  assert.equal(stored[0].targets[0].group, 'beta');
  assert.equal(stored.some(p => p.targets.some((t: { group?: string }) => t.group === 'alpha')), false);
});

test('two groups sharing a bot that both propose the same global me.md rule under different sections store one proposal', async () => {
  const base = tmp('learn-shared-global-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
  }
  writeFileSync(join(bank, 'me.md'), '# Me\n');
  const shared = msg(bot, 'apply to every repo', { session: 'sg', sourceEventId: 'eg', sourceId: 'claude:sg:eg', ms: NOW - 2000 });
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Global.', pages: [], repos: [] }), cost: 0 };
      const isAlpha = req.input.includes('# guide.md\n# alpha');
      const section = isAlpha ? 'Rules' : 'Delivery';
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [mkProposal('p1', 'me', 'Apply to every repo.', { section })],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(code, 0);
  const stored = readDayProposals(today(new Date(NOW)), { bank });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].targets.length, 2);
  assert.deepEqual(
    stored[0].targets.map((t: { group: string; target: string; section: string }) => [t.group, t.target, t.section]),
    [['alpha', 'me.md', 'Rules'], ['beta', 'me.md', 'Delivery']],
  );
});

test('rejecting a merged global me.md proposal records a dropped case for each group and gates the later beta run', async () => {
  const base = tmp('learn-shared-global-reject-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
  }
  writeFileSync(join(bank, 'me.md'), '# Me\n');
  const shared = msg(bot, 'apply to every repo', { session: 'sg', sourceEventId: 'eg', sourceId: 'claude:sg:eg', ms: NOW - 2000 });
  const askGlobal = async (req: AskInput) => {
    if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Global.', pages: [], repos: [] }), cost: 0 };
    const isAlpha = req.input.includes('# guide.md\n# alpha');
    const section = isAlpha ? 'Rules' : 'Delivery';
    return {
      text: JSON.stringify({
        events: [{ id: '1', pointIds: ['p1'] }],
        points: [mkProposal('p1', 'me', 'Apply to every repo.', { section })],
        requests: [],
      }),
      cost: 0,
    };
  };
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: askGlobal,
  });
  assert.equal(code, 0);
  const day = today(new Date(NOW));
  const before = readDayProposals(day, { bank });
  assert.equal(before.length, 1);
  assert.deepEqual(before[0].targets.map((t: { group: string; section: string }) => [t.group, t.section]), [['alpha', 'Rules'], ['beta', 'Delivery']]);

  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'rejected', at: new Date(NOW).toISOString() }, { bank }).ok, true);
  assert.deepEqual(readCases('alpha', bank).map((c: { rule: string }) => c.rule), ['Apply to every repo.']);
  assert.deepEqual(readCases('beta', bank).map((c: { rule: string }) => c.rule), ['Apply to every repo.']);

  const older = msg(bot, 'apply to every repo again', {
    session: 'sg2',
    sourceEventId: 'eg2',
    sourceId: 'claude:sg2:eg2',
    ms: NOW - 1000,
    at: new Date(NOW - 1000).toISOString(),
  });
  const res = await learnGroup({
    name: 'beta', bank, nowMs: NOW + 60000, sinceMs: 0, ask: askGlobal,
    reader: () => [older],
  });
  assert.equal(res.error, undefined);
  assert.deepEqual(res.createdRefs, []);
  assert.equal(readDayProposals(day, { bank }).length, 1);
  assert.ok(res.unsure.some(u => u.text === 'skipped dropped line: event time is not after rejection'));
});

test('--since later than cursor does not advance lastRunAt; at or before advances', async () => {
  const { bank, repo } = setup();
  const twoDaysAgo = NOW - 48 * 3600000;
  const oneDayAgo = NOW - 24 * 3600000;
  const threeDaysAgo = NOW - 72 * 3600000;
  seedCursor(bank, 'cds', { lastRunAt: new Date(twoDaysAgo).toISOString(), runs: 3 });

  const r1 = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: oneDayAgo,
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
    reader: () => [msg(repo, 'recent', { ms: oneDayAgo + 1000 })],
  });
  assert.equal(r1.error, undefined);
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, new Date(twoDaysAgo).toISOString());

  const r2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: threeDaysAgo,
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
    reader: () => [msg(repo, 'older', { ms: twoDaysAgo + 1000 })],
  });
  assert.equal(r2.error, undefined);
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, new Date(NOW).toISOString());
});

test('broken transcript over three runs retries via pending[].since without replaying old messages', async () => {
  const T1 = NOW;
  const T2 = NOW + 60_000;
  const T3 = NOW + 120_000;
  const oldMs = NOW - 48 * 3600000;
  const windowStart = NOW - 3600000;
  const msg1Ms = NOW - 10_000;
  const truncMs = NOW - 5_000;
  const newMs = T2 - 1_000;

  const { base, bank, repo } = setup();
  seedCursor(bank, 'cds', { lastRunAt: new Date(windowStart).toISOString(), runs: 3 });
  const claudeDir = join(base, 'projects', 'p');
  mkdirSync(claudeDir, { recursive: true });
  const file = join(claudeDir, 's.jsonl');
  const readerOpts = { claudeRoots: [join(base, 'projects')], opencodeDb: join(base, 'none.db'), agyDirPath: join(base, 'none-agy') };

  const writeState = (phase: number) => {
    const lines = [
      JSON.stringify({ type: 'user', timestamp: new Date(oldMs).toISOString(), cwd: repo, message: { content: 'old message' } }),
      JSON.stringify({ type: 'user', timestamp: new Date(msg1Ms).toISOString(), cwd: repo, message: { content: 'first message' } }),
    ];
    if (phase === 1) lines.push('{"type":"user","timestamp":"' + new Date(truncMs).toISOString());
    else lines.push(JSON.stringify({ type: 'user', timestamp: new Date(truncMs).toISOString(), cwd: repo, message: { content: 'completed line' } }));
    if (phase >= 2) lines.push(JSON.stringify({ type: 'user', timestamp: new Date(newMs).toISOString(), cwd: repo, message: { content: 'later message' } }));
    writeFileSync(file, lines.join('\n') + '\n');
  };

  const runPhase = async (phase: number, now: number) => {
    writeState(phase);
    const seenTexts: string[] = [];
    const res = await learnGroup({
      name: 'cds', bank, nowMs: now,
      ask: async req => {
        seenTexts.push(req.input);
        const ids = [...req.input.matchAll(/"id":"(\d+)"/g)].map(m => m[1]);
        return { text: ids.map(id => JSON.stringify({ id, result: 'skip', reason: '', pages: [], repos: [] })).join('\n'), cost: 0 };
      },
      reader: opts => readOwnerMessages({ ...opts, ...readerOpts }),
    });
    assert.equal(res.error, undefined);
    return { res, seen: seenTexts.join('\n') };
  };

  const r1 = await runPhase(1, T1);
  assert.ok(!r1.seen.includes('old message'));
  assert.ok(r1.seen.includes('first message'));
  assert.equal(r1.res.issues.length, 1);

  const r2 = await runPhase(2, T2);
  assert.ok(!r2.seen.includes('old message'));
  assert.ok(!r2.seen.includes('first message'));
  assert.ok(r2.seen.includes('completed line'));
  assert.ok(r2.seen.includes('later message'));
  assert.equal(r2.res.issues.length, 0);

  const r3 = await runPhase(3, T3);
  assert.equal(r3.seen, '');
});

test('guide changed during run aborts without advancing cursor or clearing inbox', async () => {
  const { bank, repo, dir } = setup();
  const inboxRaw = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check first' }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), inboxRaw);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T19:59:00.000Z', runs: 3 });
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      reader: () => [msg(repo, 'run smoke test')],
      ask: async req => {
        if (req.model === scanModel) return { text: scanIds(req.input).map(id => JSON.stringify({ id, result: 'keep', reason: 'rule', pages: [], repos: [] })).join('\n'), cost: 0 };
        dropLesson('cds', 'Run the smoke test before opening a PR.', { bank, now: NOW });
        return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }, { id: 'i1', pointIds: ['p2'] }], points: [mkProposal('p1', 'guide', 'New.'), { id: 'p2', kind: 'drop', evidenceIds: [], reason: 'dup' }], requests: [] }), cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.match(res.error ?? '', /file changed during the run; retry/);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), inboxRaw);
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, '2026-12-23T19:59:00.000Z');
});

test('malformed inbox line stays with warning and does not hold cursor', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  writeFileSync(join(dir, 'inbox.jsonl'), '{not json\n');
  const r1 = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [msg(repo, 'check once', { ms: NOW - 1000 })],
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
  });
  assert.equal(r1.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '{not json\n');
  assert.match(r1.report, /malformed inbox line kept/);
  assert.ok(r1.report.startsWith(reportHead('cds', { read: 1, skipped: 1, sorted: 0, inbox: 1, removed: 0, facts: 0, unclear: 1 })), r1.report);
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, new Date(NOW).toISOString());
  const r2 = await learnGroup({ name: 'cds', bank, nowMs: NOW + 1000, reader: () => [], ask: async () => ({ text: '', cost: 0 }) });
  assert.equal(r2.error, undefined);
  assert.ok(r2.report.startsWith(reportHead('cds', { read: 0, skipped: 0, sorted: 0, inbox: 1, removed: 0, facts: 0, unclear: 1 })), r2.report);
});

test('an unlinked inbox line is scanned and still sent to sort when scan skips it or fails', async () => {
  const line = (text: string) => JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text }) + '\n';
  const first = setup();
  writeFileSync(join(first.dir, 'inbox.jsonl'), line('unlinked inbox note'));
  let scanInput = '';
  let sortInput = '';
  const res = await learnGroup({
    name: 'cds', bank: first.bank, nowMs: NOW, sinceMs: 0, reader: () => [],
    ask: async req => {
      if (req.model === scanModel) {
        scanInput = req.input;
        return {
          text: scanIds(req.input).map(id => JSON.stringify({ id, result: 'skip', reason: '', pages: [], repos: [] })).join('\n'),
          cost: 0,
        };
      }
      sortInput = req.input;
      return { text: JSON.stringify({ events: [{ id: 'i1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Inbox rule.')], requests: [] }), cost: 0 };
    },
  });
  assert.equal(res.error, undefined);
  assert.deepEqual(scanIds(scanInput), ['i1']);
  assert.ok(scanInput.includes('unlinked inbox note'), scanInput);
  assert.ok(sortInput.includes('unlinked inbox note'), sortInput);
  assert.equal(sortInput.includes('# topic pages'), false);

  const second = setup();
  writeFileSync(join(second.dir, 'inbox.jsonl'), line('inbox note on scan failure'));
  const origErr = console.error;
  console.error = () => {};
  let sortAfterFail = '';
  let resFail;
  try {
    resFail = await learnGroup({
      name: 'cds', bank: second.bank, nowMs: NOW, sinceMs: 0, reader: () => [],
      ask: async req => {
        if (req.model === scanModel) return { text: 'not ndjson', cost: 0 };
        sortAfterFail = req.input;
        return { text: JSON.stringify({ events: [{ id: 'i1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Inbox rule.')], requests: [] }), cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(resFail.error, undefined);
  assert.ok(sortAfterFail.includes('inbox note on scan failure'), sortAfterFail);
  assert.equal(sortAfterFail.includes('# topic pages'), false);
});

test('a scan model error with an inbox line aborts without committing proposals or clearing the inbox', async () => {
  const { bank, dir } = setup();
  const inboxLine = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'inbox note on scan model error' }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), inboxLine);
  let sortCalled = false;
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0, reader: () => [],
      ask: async req => {
        if (req.model === scanModel) throw new Error('scan model crashed');
        sortCalled = true;
        return { text: JSON.stringify({ events: [{ id: 'i1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Inbox rule.')], requests: [] }), cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.match(res.error ?? '', /scan model crashed/);
  assert.equal(sortCalled, false);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), inboxLine);
  assert.equal(existsSync(join(bank, 'groups', 'learn', `${today(new Date(NOW))}.jsonl`)), false);
});

test('a scan model error in a chunk holding a message and an inbox line aborts without clearing the inbox or advancing cursor', async () => {
  const { bank, dir, repo } = setup();
  const inboxLine = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'inbox note beside a message' }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), inboxLine);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 2 });
  let scanInput = '';
  let sortCalled = false;
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      reader: () => [msg(repo, 'owner message in the failed chunk', { session: 's1', sourceEventId: 'e-mixed', at: '2026-12-23T10:00:00.000Z' })],
      ask: async req => {
        if (req.model === scanModel) {
          scanInput = req.input;
          throw new Error('scan model crashed on mixed chunk');
        }
        sortCalled = true;
        return { text: JSON.stringify({ events: [{ id: 'i1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Inbox rule.')], requests: [] }), cost: 0 };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.match(res.error ?? '', /scan model crashed on mixed chunk/);
  assert.equal(scanIds(scanInput).length, 2);
  assert.ok(scanInput.includes('owner message in the failed chunk'), scanInput);
  assert.ok(scanInput.includes('inbox note beside a message'), scanInput);
  assert.equal(sortCalled, false);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), inboxLine);
  assert.equal(existsSync(join(bank, 'groups', 'learn', `${today(new Date(NOW))}.jsonl`)), false);
  assert.equal(readEventsState(bank).events['claude:s1:e-mixed'].groups.cds.state, 'failed');
  assert.equal(readEventsState(bank).events['claude:s1:e-mixed'].groups.cds.errorCode, 'run_failed');
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, '2026-12-23T00:00:00.000Z');
});

test('report write failure aborts without advancing cursor or clearing inbox', async () => {
  const { bank, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  const before = readFileSync(join(dir, 'inbox.jsonl'), 'utf8');
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      reader: () => [],
      writeReport: () => { throw new Error('disk full'); },
      ask: async () => ({
        text: JSON.stringify({
          events: [{ id: 'i1', pointIds: ['p1'] }, { id: 'i2', pointIds: ['p2'] }],
          points: [mkProposal('p1', 'guide', 'Rule one.'), mkProposal('p2', 'me', 'Rule two.')],
          requests: [],
        }),
        cost: 0,
      }),
    });
  } finally {
    console.error = origErr;
  }
  assert.match(res.error ?? '', /disk full/);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), before);
  assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).lastRunAt, '2026-12-23T00:00:00.000Z');
});

test('a fork copy arriving in a later learn run is already seen', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  const ms = NOW - 5000;
  const original = msg(repo, 'copy rule words', { ms, session: 'ses-orig', sourceEventId: 'u1', sourceId: 'claude:ses-orig:u1', at: new Date(ms).toISOString() });
  await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [original],
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
  });
  let scanInput = '';
  const copy = msg(repo, 'copy rule words', { ms, session: 'ses-fork', sourceEventId: 'u9', sourceId: 'claude:ses-fork:u9', at: new Date(ms).toISOString() });
  await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000, reader: () => [copy],
    ask: async req => {
      scanInput = req.input;
      return { text: '[]', cost: 0 };
    },
  });
  assert.equal(scanInput, '');
});

test('messageFingerprint dedups already seen messages across runs', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  const m1 = msg(repo, 'first rule', { n: 1, ms: NOW - 2000, session: 's1', sourceEventId: 'e1' });
  const m2 = msg(repo, 'second rule', { n: 2, ms: NOW - 1000, session: 's1', sourceEventId: 'e2' });
  await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [m1],
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
  });
  let scanInput = '';
  await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000, reader: () => [m1, m2],
    ask: async req => {
      scanInput = req.input;
      return { text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 };
    },
  });
  assert.equal(scanInput.includes('first rule'), false);
  assert.equal(scanInput.includes('second rule'), true);
});

test('incomplete scan/sort through runLearn exits 1 with partial receipt, preserves refs, and distinguishes empty success', async () => {
  const { bank, repo, dir } = setup();
  const day = today(new Date(NOW));
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  const chatMsg = msg(repo, 'chat rule', { session: 's-inc', sourceEventId: 'e-inc', ms: NOW - 1000 });

  const origErr = console.error;
  console.error = () => {};
  const scanOut: string[] = [];
  let scanCode;
  try {
    scanCode = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '0'], {
      bank,
      out: s => scanOut.push(s),
      reader: () => [chatMsg],
      ask: async req => {
        if (req.model === scanModel) return { text: 'not valid ndjson', cost: 0 };
        return {
          text: JSON.stringify({
            events: [{ id: 'i1', pointIds: ['p1'] }, { id: 'i2', pointIds: ['p2'] }],
            points: [mkProposal('p1', 'guide', 'Inbox rule one.'), mkProposal('p2', 'howto:ops.md', 'Inbox rule two.')],
            requests: [],
          }),
          cost: 0,
        };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(scanCode, 1);
  const scanMatch = /Receipt: (.+)/.exec(scanOut.join(''));
  assert.ok(scanMatch);
  const scanRunId = scanMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const scanReceipt = readReceipt(day, scanRunId, bank);
  assert.equal(scanReceipt.ok, false);
  assert.equal(scanReceipt.groups[0].status, 'partial');
  assert.equal(scanReceipt.groups[0].created.length, 2);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '');

  const otherDir = join(bank, 'groups', 'other');
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(otherDir, 'group.json'), JSON.stringify({ repos: [], bots: [] }));
  writeFileSync(join(otherDir, 'guide.md'), '# Other\n');
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'other', target: 'groups/other/guide.md', before: '', text: '- Other only.', ownerWords: '', agentReply: '' }],
    title: 'Other', situation: 'S', rule: 'R', reason: 'Because.', recommendation: 'accept', answers: ['yes', 'yes', 'yes', 'yes'],
  }], { bank, now: new Date(NOW).toISOString() });

  const emptyOut: string[] = [];
  const emptyCode = await runLearn(['--group', 'cds', '--now', new Date(NOW + 1000).toISOString(), '--since', new Date(NOW).toISOString()], {
    bank, out: s => emptyOut.push(s), reader: () => [], ask: async () => { throw new Error('should not call'); },
  });
  assert.equal(emptyCode, 0);
  const emptyMatch = /Receipt: (.+)/.exec(emptyOut.join(''));
  assert.ok(emptyMatch);
  const emptyRunId = emptyMatch[1].replace(/^.*-([a-zA-Z0-9]+)\.json$/, '$1');
  const emptyReceipt = readReceipt(day, emptyRunId, bank);
  assert.equal(emptyReceipt.ok, true);
  assert.equal(emptyReceipt.groups[0].status, 'empty');
  assert.equal(emptyReceipt.groups[0].previouslyCommitted.length, 2);
});

test('learnGroup rejects cross-event evidence binding across retries and scopes priorDecisions with original timestamps', async () => {
  const { bank, dir } = setup();
  const otherDir = join(bank, 'groups', 'other');
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(otherDir, 'group.json'), JSON.stringify({ repos: [], bots: [] }));
  writeFileSync(join(otherDir, 'guide.md'), '# Other\n');
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 1 });

  const origAt = '2026-12-20T08:15:00.000Z';
  recordProposalsWithRefs('2026-12-20', [
    {
      op: 'add',
      targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: '- CDS prior.', ownerWords: '', agentReply: '' }],
      title: 'CDS prior', situation: 'S', rule: 'R', reason: 'Because.', recommendation: 'accept', answers: ['yes', 'yes', 'yes', 'yes'],
    },
    {
      op: 'add',
      targets: [{ group: 'other', target: 'groups/other/guide.md', before: '', text: '- OTHER_GROUP_SECRET_PRIOR.', ownerWords: '', agentReply: '' }],
      title: 'Other prior', situation: 'S', rule: 'R', reason: 'Because.', recommendation: 'accept', answers: ['yes', 'yes', 'yes', 'yes'],
    },
    {
      op: 'add',
      targets: [{ group: 'other', target: 'me.md', before: '', text: '- Shared me prior.', ownerWords: '', agentReply: '' }],
      title: 'Me prior', situation: 'S', rule: 'R', reason: 'Because.', recommendation: 'accept', answers: ['yes', 'yes', 'yes', 'yes'],
    },
  ], { bank, now: origAt });
  const priorFile = proposalDayPath('2026-12-20', bank);
  const priorRows = readDayProposals('2026-12-20', { bank });
  for (const r of priorRows) r.decision = { status: 'rejected', at: origAt };
  writeFileSync(priorFile, priorRows.map(r => JSON.stringify(r)).join('\n') + '\n');

  let capturedInput = '';
  let sortCalls = 0;
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0, reader: () => [],
      ask: async req => {
        if (req.model === scanModel) {
          const ids = [...req.input.matchAll(/^\{"id":"([^"]+)"/gm)].map(m => m[1]);
          return { text: ids.map(id => JSON.stringify({ id, result: 'skip', reason: '', pages: [], repos: [] })).join('\n'), cost: 0 };
        }
        sortCalls++;
        capturedInput = req.input;
        const marker = '# events\n';
        const start = req.input.indexOf(marker);
        const evs = start >= 0 ? req.input.slice(start + marker.length).split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
        const i2Ref = evs.find(e => e.id === 'i2')?.evidenceId ?? 'i2';
        return {
          text: JSON.stringify({
            events: [{ id: 'i1', pointIds: ['p1'] }, { id: 'i2', pointIds: ['p2'] }],
            points: [
              mkProposal('p1', 'guide', 'Cross bound rule.', { evidenceIds: [sortCalls === 1 ? 'i2' : i2Ref] }),
              mkProposal('p2', 'howto:ops.md', 'Valid rule.'),
            ],
            requests: [],
          }),
          cost: 0,
        };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.ok(sortCalls >= 2, 'expected validation retry');
  assert.equal(res.createdRefs.length, 0);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), twoLineInbox());
  assert.ok(capturedInput.includes(`at=${origAt}`));
  assert.ok(capturedInput.includes('CDS prior.'));
  assert.ok(capturedInput.includes('Shared me prior.'));
  assert.equal(capturedInput.includes('OTHER_GROUP_SECRET_PRIOR'), false);
});

test('privacy canary stays out of raw day JSONL, cases.jsonl, and receipt while CLI and Học reader hydrate evidence', async t => {
  const { base, bank, repo, dir } = setup();
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  const day = today(new Date(NOW));
  const ownerCanary = 'OWNER_CANARY_XYZ_7788';
  const replyCanary = 'REPLY_CANARY_ABC_5566';
  const m = msg(repo, `rule ${ownerCanary}`, {
    before: `reply ${replyCanary}`, session: 'ses-priv', sourceEventId: 'ev-priv', sourceId: 'claude:ses-priv:ev-priv', ms: NOW - 1000,
  });

  const out: string[] = [];
  const code = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: s => out.push(s),
    reader: () => [m],
    ask: async req => req.model === scanModel
      ? { text: JSON.stringify({ id: '1', result: 'keep', reason: 'Private lesson.', pages: [], repos: [] }), cost: 0 }
      : { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [mkProposal('p1', 'guide', 'Sanitized rule.')], requests: [] }), cost: 0 },
  });
  assert.equal(code, 0);

  const rawDay = readFileSync(proposalDayPath(day, bank), 'utf8');
  const rawCases = readFileSync(join(dir, 'cases.jsonl'), 'utf8');
  const match = /Receipt: (.+)/.exec(out.join(''));
  assert.ok(match);
  const rawReceipt = readFileSync(match[1], 'utf8');
  for (const raw of [rawDay, rawCases, rawReceipt]) {
    assert.equal(raw.includes(ownerCanary), false);
    assert.equal(raw.includes(replyCanary), false);
  }

  const env = { ...process.env, HOME: home, MEMORY_BANK: bank };
  const cli = await spawnProc(process.execPath, [SCRIPT, 'group', 'proposals', '--day', day, '--json'], { env, cwd: repo, t }).done;
  assert.equal(cli.code, 0);
  const cliRows = JSON.parse(cli.out);
  assert.equal(cliRows[0].targets[0].ownerWords, `rule ${ownerCanary}`);
  assert.equal(cliRows[0].targets[0].agentReply, `reply ${replyCanary}`);
  assert.equal(cliRows[0].sources[0].ownerWords, `rule ${ownerCanary}`);
  assert.equal(cliRows[0].sources[0].agentReply, `reply ${replyCanary}`);
  assert.match(cliRows[0].sources[0].evidenceRef, /^ev:[0-9a-f]{16}$/);

  const hydratedDay = learnDay({ day }, { bank });
  assert.equal(hydratedDay.lines[0].targets[0].ownerWords, `rule ${ownerCanary}`);
  assert.equal(hydratedDay.lines[0].sources?.[0].ownerWords, `rule ${ownerCanary}`);
  assert.equal(hydratedDay.lines[0].missingEvidence, undefined);

  const ref = evRefFor('claude:ses-priv:ev-priv');
  rmSync(join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`));
  const missingDay = learnDay({ day }, { bank });
  assert.equal(missingDay.lines[0].missingEvidence, true);
  assert.deepEqual(missingDay.lines[0].missingEvidenceRefs, [ref]);

  const legacyDay = '2026-12-10';
  writeFileSync(proposalDayPath(legacyDay, bank), JSON.stringify({
    day: legacyDay,
    number: 1,
    op: 'add',
    targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: '- Legacy rule.', ownerWords: 'legacy owner words', agentReply: 'legacy reply' }],
    decision: { status: 'waiting' },
  }) + '\n');
  const legacyRes = learnDay({ day: legacyDay }, { bank });
  assert.equal(legacyRes.lines[0].targets[0].ownerWords, 'legacy owner words');
  assert.equal(legacyRes.lines[0].missingEvidence, undefined);
});

test('learnGroup succeeds when cases.jsonl contains a legacy active row and leaves it intact', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const casesFile = join(bank, 'groups', 'cds', 'cases.jsonl');
  const legacyLine = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'Keep local.', lesson: 'Keep local.', count: 1, status: 'active' });
  writeFileSync(casesFile, `${legacyLine}\n`);
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'check rule', pages: [], repos: [] }), cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'not a lesson' }],
          requests: [],
        }),
        cost: 0,
      };
    },
    reader: () => [msg(repo, 'some owner message', { session: 's1', sourceEventId: 'e1' })],
  });
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(casesFile, 'utf8'), `${legacyLine}\n`);
});

test('learnGroup excludes hand-written, late-accepted, and null repeat rule ids from repeatChecked', async () => {
  const askPoint = (point: unknown) => async (req: AskInput) => {
    if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'correction', pages: [], repos: [] }), cost: 0 };
    return {
      text: JSON.stringify({
        events: [{ id: '1', pointIds: ['p1'] }],
        points: [point],
        requests: [],
      }),
      cost: 0,
    };
  };

  // Hand-written rule in guide.md with no accepted proposal
  {
    const { bank, repo } = setup();
    seedCursor(bank, 'cds', { runs: 1 });
    const res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
      reader: () => [msg(repo, 'hand-written rule repeat', { session: 's1', sourceEventId: 'e-hand', at: '2026-12-23T10:00:00.000Z' })],
    });
    assert.equal(res.error, undefined);
    assert.equal(readEventsState(bank).events['claude:s1:e-hand'].groups.cds.repeatChecked, undefined);
    const out: string[] = [];
    assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => out.push(s) }), 0);
    const report = JSON.parse(out.join('\n'));
    assert.equal(report.incidents.opportunities, 0);
    assert.equal(report.incidents.measured, false);
  }

  // Rule accepted strictly after eventAt
  {
    const { bank, repo } = setup();
    seedCursor(bank, 'cds', { runs: 1 });
    recordProposalsWithRefs('2026-12-23', [{
      op: 'add',
      group: 'cds',
      target: 'groups/cds/guide.md',
      before: '',
      text: '- Run the smoke test before opening a PR.',
      ownerWords: '',
      agentReply: '',
      status: 'accepted',
    }], { bank, now: '2026-12-23T12:00:00.000Z' });
    const res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
      reader: () => [msg(repo, 'before acceptance repeat', { session: 's1', sourceEventId: 'e-late', at: '2026-12-23T10:00:00.000Z' })],
    });
    assert.equal(res.error, undefined);
    assert.equal(readEventsState(bank).events['claude:s1:e-late'].groups.cds.repeatChecked, undefined);
    const out: string[] = [];
    assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => out.push(s) }), 0);
    const report = JSON.parse(out.join('\n'));
    assert.equal(report.incidents.opportunities, 0);
    assert.equal(report.incidents.measured, false);
  }

  // existingRuleId: null
  {
    const { bank, repo } = setup();
    seedCursor(bank, 'cds', { runs: 1 });
    recordProposalsWithRefs('2026-12-20', [{
      op: 'add',
      group: 'cds',
      target: 'groups/cds/guide.md',
      before: '',
      text: '- Run the smoke test before opening a PR.',
      ownerWords: '',
      agentReply: '',
      status: 'accepted',
    }], { bank, now: '2026-12-20T09:00:00.000Z' });
    const res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: null, evidenceIds: [], reason: 'no matching rule' }),
      reader: () => [msg(repo, 'null rule ref', { session: 's1', sourceEventId: 'e-null', at: '2026-12-23T10:00:00.000Z' })],
    });
    assert.equal(res.error, undefined);
    assert.equal(readEventsState(bank).events['claude:s1:e-null'].groups.cds.repeatChecked, undefined);
    const out: string[] = [];
    assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => out.push(s) }), 0);
    const report = JSON.parse(out.join('\n'));
    assert.equal(report.incidents.opportunities, 0);
    assert.equal(report.incidents.measured, false);
  }

  // Non-repeat correction with no accepted rule before eventAt
  {
    const { bank, repo } = setup();
    seedCursor(bank, 'cds', { runs: 1 });
    const res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      ask: askPoint({
        id: 'p1',
        kind: 'proposal',
        signal: 'correction',
        op: 'add',
        target: 'guide',
        before: '',
        text: 'Always run typecheck before commit.',
        section: 'Checks',
        answers: ['yes', 'yes', 'yes', 'yes'],
        title: 'Chạy typecheck',
        situation: 'Agent bỏ qua typecheck.',
        rule: 'Chạy typecheck trước khi commit.',
        recommendation: 'accept',
        evidenceIds: [],
        reason: 'Lần sau sẽ chạy typecheck.',
      }),
      reader: () => [msg(repo, 'run typecheck before committing', { session: 's1', sourceEventId: 'e-nonrep-unacc', at: '2026-12-23T10:00:00.000Z' })],
    });
    assert.equal(res.error, undefined);
    assert.equal(readEventsState(bank).events['claude:s1:e-nonrep-unacc'].groups.cds.repeatChecked, undefined);
    const out: string[] = [];
    assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => out.push(s) }), 0);
    const report = JSON.parse(out.join('\n'));
    assert.equal(report.incidents.opportunities, 0);
    assert.equal(report.incidents.measured, false);
  }
});

test('a repeat reported not checked is not counted as a checked correction', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/howto/ops.md',
    before: '',
    text: '- Check the queue before a deploy.',
    ownerWords: '',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  const prevEvMax = process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = '10';
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0,
      reader: () => [msg(repo, 'you checked no queue again', { session: 's1', sourceEventId: 'e-unc', at: '2026-12-23T10:00:00.000Z' })],
      ask: async req => {
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat ops queue rule', pages: [], repos: [] }), cost: 0 };
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['r1'] }],
            points: [{ id: 'r1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'howto:ops.md#L3', evidenceIds: [], reason: 'Check the queue before a deploy.' }],
            requests: [],
          }),
          cost: 0,
        };
      },
    });
  } finally {
    console.error = origErr;
    if (prevEvMax === undefined) delete process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = prevEvMax;
  }
  assert.equal(res.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s1:e-unc'].groups.cds.repeatChecked, undefined);
  const out: string[] = [];
  assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => out.push(s) }), 0);
  const report = JSON.parse(out.join('\n'));
  assert.equal(report.incidents.opportunities, 0);
  assert.equal(report.incidents.measured, false);
});

test('learnGroup counts rules accepted strictly before eventAt for repeat violations and non-repeat measured zeros', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/guide.md',
    before: '',
    text: '- Run the smoke test before opening a PR.',
    ownerWords: '',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  const askPoint = (point: unknown) => async (req: AskInput) => {
    if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'correction', pages: [], repos: [] }), cost: 0 };
    return {
      text: JSON.stringify({
        events: [{ id: '1', pointIds: ['p1'] }],
        points: [point],
        requests: [],
      }),
      cost: 0,
    };
  };

  const nonRepeat = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: askPoint({
      id: 'p1',
      kind: 'proposal',
      signal: 'correction',
      op: 'add',
      target: 'guide',
      before: '',
      text: 'Always run typecheck before commit.',
      section: 'Checks',
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Chạy typecheck',
      situation: 'Agent bỏ qua typecheck.',
      rule: 'Chạy typecheck trước khi commit.',
      recommendation: 'accept',
      evidenceIds: [],
      reason: 'Lần sau sẽ chạy typecheck.',
    }),
    reader: () => [msg(repo, 'run typecheck before committing', { session: 's1', sourceEventId: 'e-zero', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(nonRepeat.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s1:e-zero'].groups.cds.repeatChecked, true);
  assert.equal(readEventsState(bank).events['claude:s1:e-zero'].groups.cds.eventAt, '2026-12-23T10:00:00.000Z');
  assert.deepEqual(readIncidents(bank, { group: 'cds' }), []);
  const zeroOut: string[] = [];
  assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => zeroOut.push(s) }), 0);
  const zeroReport = JSON.parse(zeroOut.join('\n'));
  assert.equal(zeroReport.incidents.opportunities, 1);
  assert.equal(zeroReport.incidents.corrections, 0);
  assert.equal(zeroReport.incidents.measured, true);

  const repeat = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: askPoint({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(repo, 'forgot smoke test again', { session: 's2', sourceEventId: 'e-rep', at: '2026-12-23T11:00:00.000Z' })],
  });
  assert.equal(repeat.error, undefined);
  assert.equal(readEventsState(bank).events['claude:s2:e-rep'].groups.cds.repeatChecked, true);
  assert.equal(readIncidents(bank, { group: 'cds' }).length, 1);
  const repOut: string[] = [];
  assert.equal(runReport(['--group', 'cds', '--now', '2026-12-23T20:00:00.000Z', '--json'], { bank, out: s => repOut.push(s) }), 0);
  const repReport = JSON.parse(repOut.join('\n'));
  assert.equal(repReport.incidents.opportunities, 2);
  assert.equal(repReport.incidents.corrections, 1);
  assert.equal(repReport.incidents.measured, true);
});

const reportHead = (name: string, c: { read: number; skipped: number; sorted: number; inbox: number; removed: number; facts: number; unclear: number }) => [
  `# Learning report ${name} ${today(new Date(NOW))}`,
  `Messages: ${c.read} read, ${c.skipped} skipped by scan, ${c.sorted} sent to sort.`,
  `Inbox lines: ${c.inbox} read, ${c.removed} removed with a skipped message.`,
  `Facts: ${c.facts}; unclear: ${c.unclear}.`,
].join('\n');

const linkedInboxLine = (sourceId: string, eventId: string, text: string) => JSON.stringify({
  at: '2026-12-23T19:00:00.000Z',
  text,
  source: 'inbox',
  sourceEventId: eventId,
  provenance: 'owner',
  sourceLink: { sourceId },
});

const askKeepFirst = (points: unknown[]) => async (req: AskInput) => {
  if (req.model === scanModel) {
    const ids = scanIds(req.input);
    return {
      text: ids.map(id => JSON.stringify({ id, result: id === '1' ? 'keep' : 'skip', reason: id === '1' ? 'lesson' : '', pages: [], repos: [] })).join('\n'),
      cost: 0,
    };
  }
  return {
    text: JSON.stringify({ events: [{ id: '1', pointIds: points.map(p => (p as { id: string }).id) }], points, requests: [] }),
    cost: 0,
  };
};

test('the report opens with counts of messages, inbox lines, facts and unclear points', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  writeFileSync(join(dir, 'inbox.jsonl'), linkedInboxLine('claude:s1:e1', 'inbox:count-1', 'linked inbox summary') + '\n');
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [
      msg(repo, 'always run the smoke test', { n: 1, session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1' }),
      msg(repo, 'just chatting about lunch', { n: 2, session: 's2', sourceEventId: 'e2', sourceId: 'claude:s2:e2' }),
    ],
    ask: askKeepFirst([
      mkProposal('p1', 'guide', 'Run the smoke test first.'),
      { id: 'p2', kind: 'fact', evidenceIds: [], reason: 'The queue holds 10 jobs.' },
      { id: 'p3', kind: 'unclear', evidenceIds: [], reason: 'Not sure which repo.' },
    ]),
  });
  assert.equal(res.error, undefined);
  assert.ok(res.report.startsWith(reportHead('cds', { read: 2, skipped: 1, sorted: 1, inbox: 1, removed: 0, facts: 1, unclear: 1 })), res.report);
  assert.match(res.report, /## Facts the owner stated\n- The queue holds 10 jobs\./);
  assert.match(res.report, /- unsure: Not sure which repo\./);
});

test('a run where scan skips every message reports the skip count and Nothing changed', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [msg(repo, 'just chatting about lunch', { n: 1, session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1' })],
    ask: async req => {
      assert.equal(req.model, scanModel);
      return { text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 };
    },
  });
  assert.equal(res.error, undefined);
  assert.equal(res.report, `${reportHead('cds', { read: 1, skipped: 1, sorted: 0, inbox: 0, removed: 0, facts: 0, unclear: 0 })}\ncds: Nothing changed.`);
});

test('a run with no input reports zero counts and Nothing changed', async () => {
  const { bank } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [],
    ask: async () => ({ text: '', cost: 0 }),
  });
  assert.equal(res.error, undefined);
  assert.equal(res.report, `${reportHead('cds', { read: 0, skipped: 0, sorted: 0, inbox: 0, removed: 0, facts: 0, unclear: 0 })}\ncds: Nothing changed.`);
});

test('the report lists each dropped point with its reason and the owner words', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [msg(repo, 'python is fine for scripts', { n: 1, session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1' })],
    ask: askKeepFirst([{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'Not a lasting rule.' }]),
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /## Dropped points\n- Not a lasting rule\. \(owner words: "python is fine for scripts"\)/);
});

test('a linked inbox line removed with a scan-skipped message is counted apart', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  writeFileSync(join(dir, 'inbox.jsonl'), linkedInboxLine('claude:s1:e1', 'inbox:removed-1', 'linked summary') + '\n');
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    reader: () => [msg(repo, 'chatting about lunch', { n: 1, session: 's1', sourceEventId: 'e1', sourceId: 'claude:s1:e1' })],
    ask: async () => ({ text: JSON.stringify({ id: '1', result: 'skip', reason: '', pages: [], repos: [] }), cost: 0 }),
  });
  assert.equal(res.error, undefined);
  assert.ok(res.report.startsWith(reportHead('cds', { read: 1, skipped: 1, sorted: 0, inbox: 1, removed: 1, facts: 0, unclear: 0 })), res.report);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');
});

const repeatAsk = (point: unknown) => async (req: AskInput) => {
  if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat', pages: [], repos: [] }), cost: 0 };
  return {
    text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [point], requests: [] }),
    cost: 0,
  };
};

const acceptGuideSmokeRule = (bank: string, now: string) => recordProposalsWithRefs('2026-12-20', [{
  op: 'add',
  group: 'cds',
  target: 'groups/cds/guide.md',
  before: '',
  text: '- Run the smoke test before opening a PR.',
  ownerWords: '',
  agentReply: '',
  status: 'accepted',
}], { bank, now });

test('the report lists each repeat with its rule, file, owner words and whether a record was written', async () => {
  const counted = setup();
  seedCursor(counted.bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(counted.bank, '2026-12-20T09:00:00.000Z');
  const res = await learnGroup({
    name: 'cds', bank: counted.bank, nowMs: NOW, sinceMs: 0,
    ask: repeatAsk({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(counted.repo, 'you forgot the smoke test again', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /## Repeats\n- Run the smoke test before opening a PR\. in groups\/cds\/guide\.md \(owner words: "you forgot the smoke test again"\) - counted as a repeat record/);
  assert.equal(readIncidents(counted.bank, { group: 'cds' }).length, 1);

  const late = setup();
  seedCursor(late.bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(late.bank, '2026-12-23T23:00:00.000Z');
  const resLate = await learnGroup({
    name: 'cds', bank: late.bank, nowMs: NOW, sinceMs: 0,
    ask: repeatAsk({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(late.repo, 'the smoke test was skipped', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(resLate.error, undefined);
  assert.match(resLate.report, /- Run the smoke test before opening a PR\. in groups\/cds\/guide\.md \(owner words: "the smoke test was skipped"\) - not counted as a repeat record/);
  assert.deepEqual(readIncidents(late.bank, { group: 'cds' }), []);

  const noRule = setup();
  seedCursor(noRule.bank, 'cds', { runs: 1 });
  const resNoRule = await learnGroup({
    name: 'cds', bank: noRule.bank, nowMs: NOW, sinceMs: 0,
    ask: repeatAsk({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'unknown', existingRuleId: null, evidenceIds: [], reason: 'no matching rule' }),
    reader: () => [msg(noRule.repo, 'you keep doing this', { session: 's1', sourceEventId: 'e1' })],
  });
  assert.equal(resNoRule.error, undefined);
  assert.match(resNoRule.report, /## Repeats\n- no existing rule \(owner words: "you keep doing this"\) - not counted as a repeat record/);
});

test('a proposal whose exact text is already a rule is listed as a repeat and counted when a record is written', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/howto/ops.md',
    before: '',
    text: '- Check the queue before a deploy.',
    ownerWords: '',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'queue rule repeated', pages: ['ops.md'], repos: [] }), cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [mkProposal('p1', 'howto:ops.md', 'Check the queue before a deploy.', { signal: 'correction' })],
          requests: [],
        }),
        cost: 0,
      };
    },
    reader: () => [msg(repo, 'you did not check the queue', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /## Repeats\n- Check the queue before a deploy\. in groups\/cds\/howto\/ops\.md \(owner words: "you did not check the queue"\) - counted as a repeat record/);
  assert.equal(readIncidents(bank, { group: 'cds' }).length, 1);
  assert.equal(existsSync(join(bank, 'groups', 'learn', `${today(new Date(NOW))}.jsonl`)), false);
});

test('each message linked to one dropped or repeat point gets its own report line and repeat count', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(bank, '2026-12-21T12:00:00.000Z');
  const msgs: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, session: 's1', sourceEventId: 'e1', at: '2026-12-21T10:00:00.000Z', ms: Date.parse('2026-12-21T10:00:00.000Z'), d: '2026-12-21T10:00:00.000Z', before: 'I opened the PR.', msg: 'smoke test skipped early' },
    { n: 2, cli: 'claude', cwd: repo, session: 's1', sourceEventId: 'e2', at: '2026-12-21T14:00:00.000Z', ms: Date.parse('2026-12-21T14:00:00.000Z'), d: '2026-12-21T14:00:00.000Z', before: 'I opened it again.', msg: 'smoke test skipped again' },
  ];
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: Date.parse('2026-12-21T00:00:00.000Z'),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        return { text: '{"id":"1","result":"keep","reason":"smoke test repeated","pages":[],"repos":[]}\n{"id":"2","result":"keep","reason":"smoke test repeated","pages":[],"repos":[]}', cost: 0 };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['d1', 'r1'] }, { id: '2', pointIds: ['d1', 'r1'] }],
          points: [
            { id: 'd1', kind: 'drop', evidenceIds: [], reason: 'Not a lasting rule.' },
            { id: 'r1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' },
          ],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /## Dropped points\n- Not a lasting rule\. \(owner words: "smoke test skipped early"\)\n- Not a lasting rule\. \(owner words: "smoke test skipped again"\)/);
  const rule = 'Run the smoke test before opening a PR\\. in groups/cds/guide\\.md';
  assert.match(res.report, new RegExp(`## Repeats\n- ${rule} \\(owner words: "smoke test skipped early"\\) - not counted as a repeat record\n- ${rule} \\(owner words: "smoke test skipped again"\\) - counted as a repeat record`));
  assert.equal(readIncidents(bank, { group: 'cds' }).length, 1);
});

test('an unaccepted handoff is counted in unclear and listed inside the affected group reports', async () => {
  const base = tmp('learn-handoff-report-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot] }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 1 });
  }
  const shared = msg(bot, 'unaccepted handoff words', { session: 'sh', sourceEventId: 'eh', sourceId: 'claude:sh:eh' });
  const printed: string[] = [];
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank, out: s => printed.push(s),
    reader: ({ inGroup }) => (inGroup(bot) ? [shared] : []),
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'rule', pages: [], repos: [] }), cost: 0 };
      const to = req.input.includes('# guide.md\n# alpha') ? 'beta' : 'alpha';
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'other_group', group: to, evidenceIds: [], reason: `${to} rule` }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(code, 0);
  const output = printed.join('');
  const alphaSection = output.slice(output.indexOf('# Group alpha\n'), output.indexOf('# Group beta\n'));
  const betaSection = output.slice(output.indexOf('# Group beta\n'), output.indexOf('Receipt: '));
  for (const section of [alphaSection, betaSection]) {
    assert.match(section, /Facts: 0; unclear: 1\./);
    assert.match(section, /- unsure: handed off by alpha, beta and accepted by no group \(owner words: "unaccepted handoff words"\)/);
  }
});

test('dry run repeat shows not counted and writes no incident record', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(bank, '2026-12-20T09:00:00.000Z');
  const res = await learnGroup({
    name: 'cds', bank, dry: true, nowMs: NOW, sinceMs: 0,
    ask: repeatAsk({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(repo, 'you forgot the smoke test again', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /## Repeats\n- Run the smoke test before opening a PR\. in groups\/cds\/guide\.md \(owner words: "you forgot the smoke test again"\) - not counted as a repeat record/);
  assert.deepEqual(readIncidents(bank, { group: 'cds' }), []);
});

test('duplicate repeat points sharing one incidentKey mark only the written record as counted', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(bank, '2026-12-20T09:00:00.000Z');
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0,
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat', pages: [], repos: [] }), cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1', 'p2'] }],
          points: [
            { id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' },
            { id: 'p2', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' },
          ],
          requests: [],
        }),
        cost: 0,
      };
    },
    reader: () => [msg(repo, 'you forgot the smoke test again', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(res.error, undefined);
  const rule = 'Run the smoke test before opening a PR\\. in groups/cds/guide\\.md \\(owner words: "you forgot the smoke test again"\\)';
  assert.match(res.report, new RegExp(`## Repeats\n- ${rule} - counted as a repeat record\n- ${rule} - not counted as a repeat record`));
  assert.equal(readIncidents(bank, { group: 'cds' }).length, 1);
});

test('runLearn preserves a recoverable report snapshot when out throws after commit', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 1 });
  acceptGuideSmokeRule(bank, '2026-12-20T09:00:00.000Z');
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank,
    out: () => { throw new Error('stdout broken'); },
    ask: repeatAsk({ id: 'p1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Run the smoke test before opening a PR.' }),
    reader: () => [msg(repo, 'you forgot the smoke test again', { session: 's1', sourceEventId: 'e1', at: '2026-12-23T10:00:00.000Z' })],
  });
  assert.equal(code, 1);
  const reportsDir = join(bank, '.cache', 'group-learn', 'reports');
  assert.equal(existsSync(reportsDir), true);
  const files = readdirSync(reportsDir).filter(f => f.endsWith('.md'));
  assert.equal(files.length, 1);
  const reportFile = join(reportsDir, files[0]);
  assert.equal(statSync(reportFile).mode & 0o777, 0o600);
  const saved = readFileSync(reportFile, 'utf8');
  assert.match(saved, /# Group cds/);
  assert.match(saved, /counted as a repeat record/);
});
