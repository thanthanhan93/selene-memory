import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../../testkit.ts';
import { cfg } from '../../infra/config.ts';
import { dropLesson, readCases } from '../../entity/group-memory.ts';
import { readIncidents } from '../../entity/learn-incidents.ts';
import { readDayProposals, recordProposalsWithRefs, resolveDecisionHistory } from '../../entity/learn-proposals.ts';
import { readReceipt } from '../../entity/learn-receipt.ts';
import { today } from '../../infra/time.ts';
import { learnGroup, runLearn } from './learn.ts';
import { parseModelSpec, type LearnMessage } from './learn-model.ts';
import { applyPoints, loadFiles } from './learn-apply.ts';

const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/sm44-sm45-sm34.fixture.json', import.meta.url), 'utf8'));

function setup({ autoApply }: { autoApply?: unknown } = {}) {
  const base = tmp('group-learn-apply-');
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

const prop = (overrides = {}) => ({
  id: 'p1',
  kind: 'proposal',
  eventIds: ['1'],
  evidenceIds: [],
  reason: 'Lần sau làm đúng.',
  op: 'add',
  target: 'guide',
  before: '',
  text: 'Check setting before asking.',
  section: 'Rules',
  answers: ['yes', 'yes', 'yes', 'yes'],
  title: 'Kiểm tra cài đặt',
  situation: 'Agent hỏi thừa.',
  rule: 'Kiểm tra trước khi hỏi.',
  recommendation: 'accept',
  ...overrides,
});

test('applyPoints resolves ownerWords from verified events, keeps facts/unclear separate, and fails missing before on edit', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'BAD EVENT WORDS', before: 'BAD REPLY', sourceId: 'claude:s:1', evidenceRef: 'ev:1111111111111111', at: '2026-12-25T10:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'VERIFIED OWNER WORDS', before: 'VERIFIED REPLY', sourceId: 'claude:s:2', evidenceRef: 'ev:2222222222222222', at: '2026-12-25T10:05:00.000Z' },
  ];
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = applyPoints({
      points: [
        { id: 'f1', kind: 'fact', eventIds: ['1'], evidenceIds: [], reason: 'System fact only.' },
        { id: 'u1', kind: 'unclear', eventIds: ['1'], evidenceIds: [], reason: 'Ambiguous.' },
        prop({ id: 'pBad', eventIds: ['1'], op: 'edit', before: '- Line that does not exist.', text: 'New rule.' }),
        prop({ id: 'pOk', eventIds: ['2'], op: 'add', text: 'New valid rule.', notChecked: ['cat:bot:0:SOUL.md'] }),
      ],
      events: [{ id: '1', pointIds: ['f1', 'u1', 'pBad'] }, { id: '2', pointIds: ['pOk'] }],
      messages,
      inboxItems: [],
      files,
      cases: [],
      name: 'cds',
      bank,
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.facts.length, 1);
  assert.equal(res.proposalItems.length, 1);
  const item = res.proposalItems[0];
  assert.equal(item.op, 'add');
  assert.equal(item.targets[0].ownerWords, '');
  assert.equal(item.targets[0].agentReply, '');
  assert.equal(item.sources[0].evidenceRef, 'ev:2222222222222222');
  assert.equal(item.sources[0].sourceId, 'claude:s:2');
  assert.equal(item.recommendation, 'reject');
  assert.deepEqual(item.notChecked, ['cat:bot:0:SOUL.md']);
  assert.ok(res.unsure.some(u => u.text.includes('line not found for edit')));
});

test('applyPoints validates edit and delete before line against me.md', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'edit missing', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'delete missing', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2' },
    { n: 3, cli: 'claude', cwd: repo, msg: 'edit existing', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3' },
  ];
  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  let res;
  try {
    res = applyPoints({
      points: [
        prop({ id: 'pEditMiss', eventIds: ['1'], target: 'me', op: 'edit', before: '- Not in me.md.', text: 'Replacement.' }),
        prop({ id: 'pDelMiss', eventIds: ['2'], target: 'me', op: 'delete', before: '- Also missing.', text: '' }),
        prop({ id: 'pEditOk', eventIds: ['3'], target: 'me', op: 'edit', before: '- Keep replies short.', text: 'Keep replies concise.' }),
      ],
      events: [{ id: '1', pointIds: ['pEditMiss'] }, { id: '2', pointIds: ['pDelMiss'] }, { id: '3', pointIds: ['pEditOk'] }],
      messages,
      inboxItems: [],
      files,
      cases: [],
      name: 'cds',
      bank,
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.proposalItems.length, 1);
  assert.equal(res.proposalItems[0].targets[0].before, '- Keep replies short.');
  assert.equal(res.proposalItems[0].targets[0].text, '- Keep replies concise.');
  assert.equal(res.processedIds.has('1'), false);
  assert.equal(res.processedIds.has('2'), false);
  assert.equal(res.processedIds.has('3'), true);
  assert.ok(errs.some(e => e.includes('line not found for edit in me.md')));
  assert.ok(errs.some(e => e.includes('line not found for delete in me.md')));
});

test('applyPoints defers valid sibling proposals from a failed event and drops only the failed source on shared proposals', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'multi-lesson failed', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'independent ok', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2' },
  ];
  const origErr = console.error;
  console.error = () => {};
  let res;
  try {
    res = applyPoints({
      points: [
        prop({ id: 'pBad', eventIds: ['1'], op: 'edit', before: '- Missing line.', text: 'Nope.' }),
        prop({ id: 'pSibling', eventIds: ['1'], op: 'add', text: 'Should be deferred.' }),
        prop({ id: 'pShared', eventIds: ['1', '2'], op: 'add', text: 'Keep via event 2.' }),
      ],
      events: [{ id: '1', pointIds: ['pBad', 'pSibling', 'pShared'] }, { id: '2', pointIds: ['pShared'] }],
      messages,
      inboxItems: [],
      files,
      cases: [],
      name: 'cds',
      bank,
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(res.processedIds.has('1'), false);
  assert.equal(res.processedIds.has('2'), true);
  assert.equal(res.proposalItems.length, 1);
  assert.equal(res.proposalItems[0].targets[0].text, '- Keep via event 2.');
  assert.deepEqual(res.proposalItems[0].sources.map(s => s.sourceId), ['claude:s:2']);
  const guide = files.get('guide');
  assert.ok(guide);
  assert.ok(!guide.text.includes('Should be deferred.'));
});

test('ADD refused by findDroppedCase without priorDecision counts as processed and clears inbox', async () => {
  const { bank, dir } = setup();
  dropLesson('cds', 'Old dropped lesson.', { bank, now: NOW });
  writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-25T11:00:00.000Z', text: 're-propose dropped' }) + '\n');
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [],
    ask: async () => ({
      text: JSON.stringify({
        events: [{ id: 'i1', pointIds: ['p1'] }],
        points: [prop({ text: 'Old dropped lesson.' })],
        requests: [],
      }),
      cost: 0.1,
    }),
  });
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');
  assert.equal((res.report.match(/skipped dropped line/g) || []).length, 1);
});

test('SM-44/SM-45/SM-34 synthetic fixture covers e1-e5, decision history and receipt verification', async () => {
  const base = tmp('sm44-fixture-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of FIXTURE.groups) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot], autoApply: true }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
  }
  for (const pp of FIXTURE.priorProposals) {
    recordProposalsWithRefs(pp.day, [{
      op: pp.op,
      targets: pp.targets,
      title: pp.title,
      situation: pp.situation,
      rule: pp.rule,
      reason: pp.reason,
      recommendation: pp.recommendation,
      answers: pp.answers,
      status: 'waiting',
    }], { bank, now: pp.decision.at });
    const dayFile = join(bank, 'groups', 'learn', `${pp.day}.jsonl`);
    const rows = readDayProposals(pp.day, { bank });
    rows[rows.length - 1].decision = pp.decision;
    writeFileSync(dayFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }

  for (const c of FIXTURE.sm45Cases) {
    const got = resolveDecisionHistory(FIXTURE.priorProposals, {
      target: c.target,
      text: c.text,
      incidentAt: c.incidentAt,
    });
    assert.equal(got.ruleRevision, c.expected.ruleRevision, c.name);
    assert.equal(got.scope, c.expected.scope, c.name);
    assert.equal(got.effectiveAt, c.expected.effectiveAt, c.name);
    assert.equal(got.priorDecision?.status ?? null, c.expected.priorDecisionStatus, c.name);
  }

  const msgs = (Object.values(FIXTURE.events) as any[]).map(ev => ({ ...ev, ms: Date.parse(ev.at), d: ev.at, cwd: bot }));
  let scanCalls = 0;
  const output: string[] = [];
  const code = await runLearn(['--now', FIXTURE.now, '--since', '2026-12-25T09:00:00.000Z'], {
    bank,
    out: s => output.push(s),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        scanCalls++;
        return {
          text: msgs.map(m => JSON.stringify({ id: String(m.n), result: 'keep', reason: `lesson ${m.n}`, pages: [], repos: [] })).join('\n'),
          cost: 0,
        };
      }
      const isAlpha = req.input.includes('# guide.md\n# alpha');
      if (isAlpha) {
        return {
          text: JSON.stringify({
            events: [
              { id: '1', pointIds: ['p1a', 'p1b'] },
              { id: '2', pointIds: ['p23'] },
              { id: '3', pointIds: ['p23'] },
              { id: '4', pointIds: ['p4'] },
              { id: '5', pointIds: ['p5'] },
            ],
            points: [
              prop({ id: 'p1a', text: 'Run eslint before commit.' }),
              prop({ id: 'p1b', text: 'Quote paths with spaces.' }),
              prop({ id: 'p23', text: 'Check the current setting before asking to enable it.' }),
              prop({ id: 'p4', text: 'Never amend pushed commits.' }),
              prop({
                id: 'p5',
                evidenceIds: ['dec:2026-12-22#1'],
                text: 'Reconsider skipping lint for docs-only typos.',
                answers: ['yes', 'yes', 'no', 'yes'],
                recommendation: 'reject',
              }),
            ],
            requests: [],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [
            { id: '1', pointIds: ['d1'] },
            { id: '2', pointIds: ['d2'] },
            { id: '3', pointIds: ['d3'] },
            { id: '4', pointIds: ['p4'] },
            { id: '5', pointIds: ['d5'] },
          ],
          points: [
            { id: 'd1', kind: 'drop', evidenceIds: [], reason: 'Không áp dụng.' },
            { id: 'd2', kind: 'drop', evidenceIds: [], reason: 'Không áp dụng.' },
            { id: 'd3', kind: 'drop', evidenceIds: [], reason: 'Không áp dụng.' },
            prop({ id: 'p4', text: 'Never amend pushed commits.' }),
            { id: 'd5', kind: 'drop', evidenceIds: [], reason: 'Không áp dụng.' },
          ],
          requests: [],
        }),
        cost: 0,
      };
    },
  });

  assert.equal(code, 0);
  assert.equal(scanCalls, 1);

  assert.equal(readFileSync(join(bank, 'groups', 'alpha', 'guide.md'), 'utf8'), '# alpha\n');
  const day = today(new Date(FIXTURE.now));
  const stored = readDayProposals(day, { bank });
  assert.ok(stored.every(p => p.decision.status === 'waiting'));

  const p23 = stored.find(p => p.targets[0].text.includes('Check the current setting'));
  assert.ok(p23);
  assert.equal(p23.sources.length, 2);

  const p5 = stored.find(p => p.targets[0].text.includes('docs-only typos'));
  assert.ok(p5);
  assert.equal(p5.priorDecision.day, '2026-12-22');
  assert.equal(p5.priorDecision.number, 1);
  assert.equal(p5.priorDecision.status, 'rejected');
  assert.equal(p5.recommendation, 'reject');

  const match = /Receipt: (.+)/.exec(output.join(''));
  assert.ok(match, 'expected Receipt line on stdout');
  assert.equal(existsSync(match[1]), true);
  const runId = match[1].replace(/^.*-(\w+)\.json$/, '$1');
  const receipt = readReceipt(day, runId, bank);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.groups.length, 2);
  assert.ok(receipt.groups.every((g: { status?: unknown }) => g.status === 'ok'));
  assert.equal(readReceipt(day, 'no-such-run', bank), null);
});

test('shared-bot other_group handoff warns when unaccepted and rejects inbox handoff', async () => {
  const base = tmp('group-learn-handoff-');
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
  const msgs: LearnMessage[] = [{ n: 1, ms: NOW - 1000, d: '2026-12-25T11:59', cli: 'claude', cwd: bot, before: 'reply text', msg: 'unaccepted handoff' }];
  const printed: string[] = [];
  const origErr = console.error;
  console.error = () => {};
  let code;
  try {
    code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
      bank,
      out: s => printed.push(s),
      reader: () => msgs,
      ask: async req => {
        if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'rule', pages: [], repos: [] }), cost: 0 };
        if (req.input.includes('# guide.md\n# alpha')) {
          return {
            text: JSON.stringify({
              events: [{ id: '1', pointIds: ['p1'] }],
              points: [{ id: 'p1', kind: 'other_group', group: 'beta', evidenceIds: [], reason: 'beta rule' }],
              requests: [],
            }),
            cost: 0,
          };
        }
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'other_group', group: 'alpha', evidenceIds: [], reason: 'alpha rule' }],
            requests: [],
          }),
          cost: 0,
        };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(code, 0);
  assert.match(printed.join(''), /handed off by alpha, beta and accepted by no group/);

  const inboxLine = JSON.stringify({ at: '2026-12-25T11:00:00.000Z', text: 'belongs to beta only' }) + '\n';
  writeFileSync(join(bank, 'groups', 'alpha', 'inbox.jsonl'), inboxLine);
  const inboxOut: string[] = [];
  console.error = () => {};
  let inboxCode;
  try {
    inboxCode = await runLearn(['--group', 'alpha', '--now', new Date(NOW + 1000).toISOString(), '--since', new Date(NOW).toISOString()], {
      bank,
      out: s => inboxOut.push(s),
      reader: () => [],
      ask: async () => ({
        text: JSON.stringify({
          events: [{ id: 'i1', pointIds: ['p2'] }],
          points: [{ id: 'p2', kind: 'other_group', group: 'beta', evidenceIds: [], reason: 'inbox beta' }],
          requests: [],
        }),
        cost: 0,
      }),
    });
  } finally {
    console.error = origErr;
  }
  assert.equal(inboxCode, 1);
  assert.equal(readFileSync(join(bank, 'groups', 'alpha', 'inbox.jsonl'), 'utf8'), inboxLine);
  assert.match(inboxOut.join(''), /unprocessed inbox line kept.*belongs to beta only/);
});

test('applyPoints gates dropped/rejected adds by original event time vs rejection time and marks reconsideration', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [{ at: droppedAt, droppedAt, text: 'Skip lint.', lesson: 'Skip lint.', count: 1, status: 'dropped' }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'Skip lint before drop', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-21T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'Skip lint same time', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: droppedAt },
    { n: 3, cli: 'claude', cwd: repo, msg: 'Skip lint missing time', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3', at: '' },
    { n: 4, cli: 'claude', cwd: repo, msg: 'Skip lint after drop', before: '', sourceId: 'claude:s:4', evidenceRef: 'ev:4', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pBefore', eventIds: ['1'], text: 'Skip lint.' }),
      prop({ id: 'pEqual', eventIds: ['2'], text: 'Skip lint.' }),
      prop({ id: 'pMissing', eventIds: ['3'], text: 'Skip lint.' }),
      prop({ id: 'pAfter', eventIds: ['4'], text: 'Skip lint.' }),
    ],
    events: [
      { id: '1', pointIds: ['pBefore'] },
      { id: '2', pointIds: ['pEqual'] },
      { id: '3', pointIds: ['pMissing'] },
      { id: '4', pointIds: ['pAfter'] },
    ],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  assert.equal(res.unsure.filter(u => u.text === 'skipped dropped line: event time is not after rejection').length, 3);
  assert.equal(res.proposalItems.length, 1);
  assert.equal(res.proposalItems[0].reconsideration, true);
  assert.equal(res.proposalItems[0].status, 'waiting');
  assert.deepEqual(res.proposalItems[0].priorDecision, {
    status: 'rejected',
    at: droppedAt,
    source: 'cases.jsonl',
  });
});

test('learnGroup stops emitting raw active cases and records only eligible correction incidents', async () => {
  const { bank, repo } = setup();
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

  const msgs: LearnMessage[] = [{
    n: 1,
    cli: 'claude',
    session: 's1',
    sourceEventId: 'ev-inc-1',
    cwd: repo,
    at: '2026-12-21T10:00:00.000Z',
    ms: Date.parse('2026-12-21T10:00:00.000Z'),
    d: '2026-12-21T10:00:00.000Z',
    before: 'I opened the PR without smoke test.',
    msg: 'You forgot the smoke test again.',
  }];
  const res = await learnGroup({
    name: 'cds',
    bank,
    nowMs: NOW,
    sinceMs: Date.parse('2026-12-21T00:00:00.000Z'),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat smoke test', pages: [], repos: [] }), cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['r1'] }],
          points: [{
            id: 'r1',
            kind: 'repeat',
            signal: 'correction',
            existingRuleId: 'guide#L3',
            eventIds: ['1'],
            evidenceIds: [],
            reason: 'Run the smoke test before opening a PR.',
          }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  assert.deepEqual(readCases('cds', bank), []);
  const incidents = readIncidents(bank);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].group, 'cds');
  assert.equal(incidents[0].target, 'groups/cds/guide.md');
  assert.equal(incidents[0].ruleRevision, '2026-12-20#1');
  assert.equal(incidents[0].kind, 'correction');
  assert.equal(incidents[0].cause, 'unknown');
  assert.equal(incidents[0].violationConfirmed, false);
});

test('a correction event before the rule was accepted creates no repeat incident', async () => {
  const { bank, repo } = setup();
  recordProposalsWithRefs('2026-12-22', [{
    op: 'add',
    group: 'cds',
    target: 'groups/cds/guide.md',
    before: '',
    text: '- Run the smoke test before opening a PR.',
    ownerWords: '',
    agentReply: '',
    status: 'accepted',
  }], { bank, now: '2026-12-22T09:00:00.000Z' });

  const msgs: LearnMessage[] = [{
    n: 1,
    cli: 'claude',
    session: 's1',
    sourceEventId: 'ev-inc-before',
    cwd: repo,
    at: '2026-12-21T10:00:00.000Z',
    ms: Date.parse('2026-12-21T10:00:00.000Z'),
    d: '2026-12-21T10:00:00.000Z',
    before: 'I opened the PR without smoke test.',
    msg: 'You forgot the smoke test again.',
  }];
  const res = await learnGroup({
    name: 'cds',
    bank,
    nowMs: NOW,
    sinceMs: Date.parse('2026-12-21T00:00:00.000Z'),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) return { text: JSON.stringify({ id: '1', result: 'keep', reason: 'repeat smoke test', pages: [], repos: [] }), cost: 0 };
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['r1'] }],
          points: [{
            id: 'r1',
            kind: 'repeat',
            signal: 'correction',
            cause: 'violation',
            existingRuleId: 'guide#L3',
            eventIds: ['1'],
            evidenceIds: [],
            reason: 'Run the smoke test before opening a PR.',
          }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.error, undefined);
  assert.deepEqual(readIncidents(bank), []);
});

test('applyPoints resolves repeat incidents from existingRuleId, guards duplicate add kind, and filters multi-source reconsideration', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [{ at: droppedAt, droppedAt, text: 'Skip lint.', lesson: 'Skip lint.', count: 1, status: 'dropped' }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'me rule repeat', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'howto rule repeat', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-23T09:01:00.000Z' },
    { n: 3, cli: 'claude', cwd: repo, msg: 'unresolvable repeat prose', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3', at: '2026-12-23T09:02:00.000Z' },
    { n: 4, cli: 'claude', cwd: repo, msg: 'reminder dup add', before: '', sourceId: 'claude:s:4', evidenceRef: 'ev:4', at: '2026-12-23T09:03:00.000Z' },
    { n: 5, cli: 'claude', cwd: repo, msg: 'correction dup add', before: '', sourceId: 'claude:s:5', evidenceRef: 'ev:5', at: '2026-12-23T09:04:00.000Z' },
    { n: 6, cli: 'claude', cwd: repo, msg: 'old before drop', before: '', sourceId: 'claude:s:6', evidenceRef: 'ev:6', at: '2026-12-21T09:00:00.000Z' },
    { n: 7, cli: 'claude', cwd: repo, msg: 'new after drop', before: '', sourceId: 'claude:s:7', evidenceRef: 'ev:7', at: '2026-12-23T10:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      { id: 'rMe', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'me#L3', eventIds: ['1'], evidenceIds: [], reason: 'unrelated prose' },
      { id: 'rHowto', kind: 'repeat', signal: 'correction', existingRuleId: 'howto:ops.md#L3', eventIds: ['2'], evidenceIds: [], reason: 'other prose' },
      { id: 'rNull', kind: 'repeat', signal: 'correction', existingRuleId: null, eventIds: ['3'], evidenceIds: [], reason: 'Run the smoke test before opening a PR.' },
      prop({ id: 'pDupRem', eventIds: ['4'], signal: 'reminder', text: 'Run the smoke test before opening a PR.' }),
      prop({ id: 'pDupCorr', eventIds: ['5'], signal: 'correction', text: 'Run the smoke test before opening a PR.' }),
      prop({ id: 'pMulti', eventIds: ['6', '7'], text: 'Skip lint.' }),
    ],
    events: [
      { id: '1', pointIds: ['rMe'] },
      { id: '2', pointIds: ['rHowto'] },
      { id: '3', pointIds: ['rNull'] },
      { id: '4', pointIds: ['pDupRem'] },
      { id: '5', pointIds: ['pDupCorr'] },
      { id: '6', pointIds: ['pMulti'] },
      { id: '7', pointIds: ['pMulti'] },
    ],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });

  const meInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:1');
  assert.ok(meInc);
  assert.equal(meInc.target, 'me.md');
  assert.equal(meInc.text, 'Keep replies short.');
  assert.equal(meInc.cause, 'violation');

  const howtoInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:2');
  assert.ok(howtoInc);
  assert.equal(howtoInc.target, 'groups/cds/howto/ops.md');
  assert.equal(howtoInc.text, 'Check the queue before a deploy.');
  assert.equal(howtoInc.cause, 'unknown');

  assert.equal(res.plannedIncidents.find(i => i.sourceId === 'claude:s:3'), undefined);

  const dupRemInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:4');
  assert.ok(!dupRemInc || dupRemInc.kind !== 'correction');

  const dupCorrInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:5');
  assert.ok(dupCorrInc);
  assert.equal(dupCorrInc.kind, 'correction');

  assert.equal(res.proposalItems.length, 1);
  assert.equal(res.proposalItems[0].reconsideration, true);
  assert.equal(res.proposalItems[0].status, 'waiting');
  assert.deepEqual(res.proposalItems[0].sources.map(s => s.sourceId), ['claude:s:7']);
});

test('applyPoints reports a planned incident and creates no proposal for an identical existing me.md line', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'keep replies short', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [prop({ id: 'pMeDup', eventIds: ['1'], target: 'me', text: '- Keep replies short.', signal: 'correction' })],
    events: [{ id: '1', pointIds: ['pMeDup'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  assert.equal(res.meProposals.length, 0);
  assert.equal(res.processedIds.has('1'), true);
  const inc = res.plannedIncidents.find(i => i.target === 'me.md');
  assert.ok(inc);
  assert.equal(inc.text, 'Keep replies short.');
  assert.equal(inc.kind, 'correction');
  assert.equal(inc.cause, 'unknown');
});

test('applyPoints gates rejected or dropped edits by event time and marks reconsideration with priorDecision', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [{ at: droppedAt, droppedAt, text: '- New queue rule.', lesson: 'New queue rule.', count: 1, status: 'dropped' }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'edit before drop', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-21T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'edit at drop', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: droppedAt },
    { n: 3, cli: 'claude', cwd: repo, msg: 'edit after drop', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3', at: '2026-12-23T09:00:00.000Z' },
    { n: 4, cli: 'claude', cwd: repo, msg: 'edit before decision', before: '', sourceId: 'claude:s:4', evidenceRef: 'ev:4', at: '2026-12-21T10:00:00.000Z' },
    { n: 5, cli: 'claude', cwd: repo, msg: 'edit after decision', before: '', sourceId: 'claude:s:5', evidenceRef: 'ev:5', at: '2026-12-23T10:00:00.000Z' },
  ];
  const priorDecisions = [
    { day: '2026-12-22', number: 7, op: 'edit', decision: { status: 'rejected', at: droppedAt, reason: 'not now' } },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'eBefore', eventIds: ['1'], op: 'edit', before: '- Run the smoke test before opening a PR.', text: '- New queue rule.' }),
      prop({ id: 'eEqual', eventIds: ['2'], op: 'edit', before: '- Run the smoke test before opening a PR.', text: '- New queue rule.' }),
      prop({ id: 'eAfter', eventIds: ['3'], op: 'edit', before: '- Run the smoke test before opening a PR.', text: '- New queue rule.' }),
      prop({ id: 'dBefore', eventIds: ['4'], evidenceIds: ['dec:2026-12-22#7'], op: 'edit', before: '- Run the smoke test before opening a PR.', text: '- Another queue rule.' }),
      prop({ id: 'dAfter', eventIds: ['5'], evidenceIds: ['dec:2026-12-22#7'], op: 'edit', before: '- Run the smoke test before opening a PR.', text: '- Another queue rule.' }),
    ],
    events: [
      { id: '1', pointIds: ['eBefore'] },
      { id: '2', pointIds: ['eEqual'] },
      { id: '3', pointIds: ['eAfter'] },
      { id: '4', pointIds: ['dBefore'] },
      { id: '5', pointIds: ['dAfter'] },
    ],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
    priorDecisions,
  });
  assert.equal(res.unsure.filter(u => u.text === 'skipped dropped line: event time is not after rejection').length, 3);
  assert.equal(res.proposalItems.length, 2);
  const dropped = res.proposalItems.find(p => p.targets[0].text === '- New queue rule.');
  assert.ok(dropped);
  assert.equal(dropped.reconsideration, true);
  assert.deepEqual(dropped.priorDecision, { status: 'rejected', at: droppedAt, source: 'cases.jsonl' });
  const decided = res.proposalItems.find(p => p.targets[0].text === '- Another queue rule.');
  assert.ok(decided);
  assert.equal(decided.reconsideration, true);
  assert.deepEqual(decided.priorDecision, { day: '2026-12-22', number: 7, status: 'rejected', at: droppedAt, reason: 'not now' });
});

test('applyPoints passes a normalized proposal section to the primary add target and a page heading to the guide target', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'guide section', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'page section', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pSec', eventIds: ['1'], target: 'guide', text: 'Check setting.', section: '  ## Rules ' }),
      prop({
        id: 'pPtr',
        eventIds: ['2'],
        target: 'howto:new-page.md',
        text: 'Page rule.',
        section: 'Deploy',
        guidePointer: '- When deploying, read `new-page.md` first.',
      }),
    ],
    events: [{ id: '1', pointIds: ['pSec'] }, { id: '2', pointIds: ['pPtr'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 2);
  const sec = res.proposalItems.find(p => p.targets[0].text === '- Check setting.');
  assert.ok(sec);
  assert.equal(sec.targets[0].section, 'Rules');
  const ptr = res.proposalItems.find(p => p.targets[0].text === '- Page rule.');
  assert.ok(ptr);
  assert.equal(ptr.targets.length, 2);
  assert.equal(ptr.targets[0].section, 'Deploy');
  assert.equal(ptr.targets[1].target, 'groups/cds/guide.md');
  assert.equal(ptr.targets[1].section, 'Topic pages in `~/bank/groups/cds/howto/`');
});

test('applyPoints gates an edit only when its new text matches a rejected rule exactly and never when only before matches', () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- Run the smoke test before opening a PR.\n- Check the queue.\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- Unrelated ops rule.\n');
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [
    { at: droppedAt, droppedAt, text: '- Run the smoke test before opening a PR.', lesson: 'Run the smoke test before opening a PR.', count: 1, status: 'dropped' },
    { at: droppedAt, droppedAt, text: '- Check the queue before a deploy.', lesson: 'Check the queue before a deploy.', count: 1, status: 'dropped' },
  ];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'unrelated before drop', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-21T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'exact before drop', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-21T09:00:00.000Z' },
    { n: 3, cli: 'claude', cwd: repo, msg: 'exact after drop', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({
        id: 'pUnrelated',
        eventIds: ['1'],
        op: 'edit',
        before: '- Run the smoke test before opening a PR.',
        text: '- Run the smoke test before opening a PR, and check the queue.',
      }),
      prop({ id: 'pExactBefore', eventIds: ['2'], op: 'edit', before: '- Check the queue.', text: '- Check the queue before a deploy.' }),
      prop({ id: 'pExactAfter', eventIds: ['3'], op: 'edit', before: '- Check the queue.', text: '- Check the queue before a deploy.' }),
    ],
    events: [{ id: '1', pointIds: ['pUnrelated'] }, { id: '2', pointIds: ['pExactBefore'] }, { id: '3', pointIds: ['pExactAfter'] }],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  const unrelated = res.proposalItems.find(p => p.targets[0].text === '- Run the smoke test before opening a PR, and check the queue.');
  assert.ok(unrelated);
  assert.equal(unrelated.reconsideration, undefined);
  assert.equal(res.unsure.filter(u => u.text === 'skipped dropped line: event time is not after rejection').length, 1);
  const gated = res.proposalItems.filter(p => p.targets[0].text === '- Check the queue before a deploy.');
  assert.equal(gated.length, 1);
  assert.equal(gated[0].reconsideration, true);
  assert.deepEqual(gated[0].priorDecision, { status: 'rejected', at: droppedAt, source: 'cases.jsonl' });
  assert.equal(gated[0].sources.length, 1);
  assert.equal(gated[0].sources[0].evidenceRef, 'ev:3');
});

test('applyPoints keeps the normalized section on edit and delete proposal targets', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'edit section', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'delete section', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pEdit', eventIds: ['1'], op: 'edit', target: 'guide', before: '- Run the smoke test before opening a PR.', text: 'Run the smoke test first.', section: '  ## Checks ' }),
      prop({ id: 'pDelete', eventIds: ['2'], op: 'delete', target: 'guide', before: '- Run the smoke test before opening a PR.', text: '', section: 'Checks' }),
    ],
    events: [{ id: '1', pointIds: ['pEdit'] }, { id: '2', pointIds: ['pDelete'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 2);
  const edit = res.proposalItems.find(p => p.op === 'edit');
  assert.ok(edit);
  assert.equal(edit.targets[0].section, 'Checks');
  assert.equal(edit.targets[0].before, '- Run the smoke test before opening a PR.');
  assert.equal(edit.targets[0].text, '- Run the smoke test first.');
  const del = res.proposalItems.find(p => p.op === 'delete');
  assert.ok(del);
  assert.equal(del.targets[0].section, 'Checks');
  assert.equal(del.targets[0].before, '- Run the smoke test before opening a PR.');
});

test('applyPoints sets a new page guide target to the guide Topic pages heading, else the canonical heading', () => {
  const { bank, repo, dir } = setup();
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'page without topic heading', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
  ];
  const point = prop({
    id: 'pPtr',
    eventIds: ['1'],
    target: 'howto:new-page.md',
    text: 'Page rule.',
    section: 'Deploy',
    guidePointer: '- When deploying, read `new-page.md` first.',
  });

  const withoutHeading = applyPoints({
    points: [point],
    events: [{ id: '1', pointIds: ['pPtr'] }],
    messages,
    inboxItems: [],
    files: loadFiles('cds', bank),
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(withoutHeading.proposalItems[0].targets[1].section, 'Topic pages in `~/bank/groups/cds/howto/`');

  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n## Topic pages\n- Existing pointer.\n\n## Rules\n- Rule one.\n');
  const withHeading = applyPoints({
    points: [point],
    events: [{ id: '1', pointIds: ['pPtr'] }],
    messages,
    inboxItems: [],
    files: loadFiles('cds', bank),
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(withHeading.proposalItems[0].targets[1].section, 'Topic pages');
});

test('applyPoints strips the inline rule id marker the model copied into before and text', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'edit with marker', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'delete with marker', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2' },
    { n: 3, cli: 'claude', cwd: repo, msg: 'add with marker', before: '', sourceId: 'claude:s:3', evidenceRef: 'ev:3' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pEdit', eventIds: ['1'], op: 'edit', target: 'guide', before: '[guide#L3] - Run the smoke test before opening a PR.', text: '[guide#L3] - Run the smoke test first.' }),
      prop({ id: 'pDelete', eventIds: ['2'], op: 'delete', target: 'howto:ops.md', before: '[howto:ops.md#L3] - Check the queue before a deploy.', text: '' }),
      prop({ id: 'pAdd', eventIds: ['3'], op: 'add', target: 'me', text: '[me#L3] - Read the queue before replying.' }),
    ],
    events: [{ id: '1', pointIds: ['pEdit'] }, { id: '2', pointIds: ['pDelete'] }, { id: '3', pointIds: ['pAdd'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 3);
  const edit = res.proposalItems.find(p => p.op === 'edit');
  assert.ok(edit);
  assert.equal(edit.targets[0].before, '- Run the smoke test before opening a PR.');
  assert.equal(edit.targets[0].text, '- Run the smoke test first.');
  const del = res.proposalItems.find(p => p.op === 'delete');
  assert.ok(del);
  assert.equal(del.targets[0].before, '- Check the queue before a deploy.');
  const add = res.proposalItems.find(p => p.op === 'add');
  assert.ok(add);
  assert.equal(add.targets[0].before, '');
  assert.equal(add.targets[0].text, '- Read the queue before replying.');
  assert.equal(res.meProposals[0].line, '- Read the queue before replying.');
  const guide = files.get('guide');
  const ops = files.get('howto:ops.md');
  assert.ok(guide);
  assert.ok(ops);
  assert.equal(guide.text.includes('#L'), false);
  assert.equal(guide.text.includes('- Run the smoke test first.'), true);
  assert.equal(ops.text.includes('Check the queue'), false);
  for (const item of [...res.proposalItems, ...res.changes, ...res.meProposals]) {
    assert.equal(JSON.stringify(item).includes('#L'), false, JSON.stringify(item));
  }
});

test('applyPoints strips the marker before the duplicate add and dropped line checks', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [{ at: droppedAt, droppedAt, text: 'Skip lint.', lesson: 'Skip lint.', count: 1, status: 'dropped' }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'dup with marker', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'dropped with marker', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-21T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pDup', eventIds: ['1'], target: 'guide', signal: 'correction', text: '[guide#L3] - Run the smoke test before opening a PR.' }),
      prop({ id: 'pDropped', eventIds: ['2'], target: 'guide', text: '[guide#L9] - Skip lint.' }),
    ],
    events: [{ id: '1', pointIds: ['pDup'] }, { id: '2', pointIds: ['pDropped'] }],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  const dup = res.plannedIncidents.find(i => i.sourceId === 'claude:s:1');
  assert.ok(dup);
  assert.equal(dup.text, 'Run the smoke test before opening a PR.');
  assert.equal(dup.kind, 'correction');
  assert.ok(res.unsure.some(u => u.text === 'skipped dropped line: event time is not after rejection'));
});

test('applyPoints matches an add or edit proposal against every current rule including an unsent page', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'queue rule add', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'queue rule edit', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-23T09:01:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pAdd', eventIds: ['1'], target: 'guide', text: 'Check the queue before a deploy.', signal: 'correction' }),
      prop({ id: 'pEdit', eventIds: ['2'], op: 'edit', target: 'guide', before: '- Run the smoke test before opening a PR.', text: 'Check the queue before a deploy.' }),
    ],
    events: [{ id: '1', pointIds: ['pAdd'] }, { id: '2', pointIds: ['pEdit'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  const addInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:1');
  assert.ok(addInc);
  assert.equal(addInc.target, 'groups/cds/howto/ops.md');
  assert.equal(addInc.text, 'Check the queue before a deploy.');
  const editInc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:2');
  assert.ok(editInc);
  assert.equal(editInc.target, 'groups/cds/howto/ops.md');
});

test('applyPoints records one incident per correction event linked to an exact-match proposal', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'dup smoke test one', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'dup smoke test two', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-23T10:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [prop({ id: 'pDup', eventIds: ['1', '2'], target: 'guide', signal: 'correction', text: 'Run the smoke test before opening a PR.' })],
    events: [{ id: '1', pointIds: ['pDup'] }, { id: '2', pointIds: ['pDup'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  assert.deepEqual(res.plannedIncidents.map(i => i.sourceId).sort(), ['claude:s:1', 'claude:s:2']);
  assert.deepEqual(res.plannedIncidents.map(i => i.eventAt).sort(), ['2026-12-23T09:00:00.000Z', '2026-12-23T10:00:00.000Z']);
  assert.deepEqual(res.plannedIncidents.map(i => i.kind), ['correction', 'correction']);
});

test('applyPoints compares every duplicate case row and uses the latest rejection time', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const cases = [
    { rule: '- Skip lint.', date: '2026-12-21T10:00:00.000Z' },
    { rule: '- Skip lint.', date: '2026-12-24T10:00:00.000Z' },
  ];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'skip lint again', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [prop({ id: 'pDropped', eventIds: ['1'], target: 'guide', text: 'Skip lint.' })],
    events: [{ id: '1', pointIds: ['pDropped'] }],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  assert.ok(res.unsure.some(u => u.text === 'skipped dropped line: event time is not after rejection'));

  const newest = applyPoints({
    points: [prop({ id: 'pDropped', eventIds: ['1'], target: 'guide', text: 'Skip lint.' })],
    events: [{ id: '1', pointIds: ['pDropped'] }],
    messages: [{ ...messages[0], at: '2026-12-25T09:00:00.000Z' }],
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  assert.ok(newest.proposalItems[0]?.reconsideration);
  assert.equal(newest.proposalItems[0].priorDecision?.at, '2026-12-24T10:00:00.000Z');
});

test('applyPoints gates an add or edit from the whole rejection history and lets a newer owner message reopen it', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const rejectedAt = '2026-12-22T10:00:00.000Z';
  const priorDecisions = [{
    day: '2026-12-22',
    number: 3,
    op: 'add',
    targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: '- Never skip the smoke test.' }],
    decision: { status: 'rejected', at: rejectedAt, reason: 'not now' },
  }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'old before rejection', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-21T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'new after rejection', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pOld', eventIds: ['1'], target: 'guide', text: 'Never skip the smoke test.' }),
      prop({ id: 'pNew', eventIds: ['2'], target: 'howto:ops.md', text: 'Never skip the smoke test.' }),
    ],
    events: [{ id: '1', pointIds: ['pOld'] }, { id: '2', pointIds: ['pNew'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
    priorDecisions,
  });
  assert.equal(res.unsure.filter(u => u.text === 'skipped dropped line: event time is not after rejection').length, 1);
  assert.equal(res.proposalItems.length, 1);
  const reopened = res.proposalItems[0];
  assert.equal(reopened.reconsideration, true);
  assert.deepEqual(reopened.priorDecision, { day: '2026-12-22', number: 3, status: 'rejected', at: rejectedAt, reason: 'not now' });
});

test('applyPoints reports a repeat with notChecked as unsure and records no incident', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'queue repeat', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [{
      id: 'r1', kind: 'repeat', signal: 'correction', existingRuleId: 'howto:ops.md#L3',
      eventIds: ['1'], evidenceIds: [], reason: 'ops queue rule', notChecked: ['cat:howto:ops.md'],
    }],
    events: [{ id: '1', pointIds: ['r1'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.plannedIncidents.length, 0);
  assert.ok(res.unsure.some(u => u.text.startsWith('repeat not checked') && u.text.includes('cat:howto:ops.md')));
});

test('applyPoints catches a reworded rejected add by substring >= 12 chars and reconsiders it after rejection', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const droppedAt = '2026-12-22T10:00:00.000Z';
  const cases = [{ rule: 'Always skip lint for drafts', date: droppedAt }];
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'before drop', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-21T09:00:00.000Z' },
    { n: 2, cli: 'claude', cwd: repo, msg: 'after drop', before: '', sourceId: 'claude:s:2', evidenceRef: 'ev:2', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [
      prop({ id: 'pBefore', eventIds: ['1'], target: 'guide', text: 'Always skip lint for drafts when rushing.' }),
      prop({ id: 'pAfter', eventIds: ['2'], target: 'guide', text: 'Always skip lint for drafts when rushing.' }),
    ],
    events: [{ id: '1', pointIds: ['pBefore'] }, { id: '2', pointIds: ['pAfter'] }],
    messages,
    inboxItems: [],
    files,
    cases,
    name: 'cds',
    bank,
  });
  assert.equal(res.unsure.filter(u => u.text === 'skipped dropped line: event time is not after rejection').length, 1);
  assert.equal(res.proposalItems.length, 1);
  assert.equal(res.proposalItems[0].reconsideration, true);
  assert.deepEqual(res.proposalItems[0].priorDecision, { status: 'rejected', at: droppedAt, source: 'cases.jsonl' });
  assert.deepEqual(res.proposalItems[0].sources.map(s => s.sourceId), ['claude:s:2']);
});

test('applyPoints matches an exact non-bulleted rule on an unsent topic page', () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\nCheck the queue before a deploy.\n');
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'plain rule dup', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [prop({ id: 'pAdd', eventIds: ['1'], target: 'guide', text: 'Check the queue before a deploy.', signal: 'correction' })],
    events: [{ id: '1', pointIds: ['pAdd'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.proposalItems.length, 0);
  const inc = res.plannedIncidents.find(i => i.sourceId === 'claude:s:1');
  assert.ok(inc);
  assert.equal(inc.target, 'groups/cds/howto/ops.md');
  assert.equal(inc.text, 'Check the queue before a deploy.');
});

test('applyPoints reports an unchecked proposal matching a current rule in unsure and creates no incident', () => {
  const { bank, repo } = setup();
  const files = loadFiles('cds', bank);
  const messages: LearnMessage[] = [
    { n: 1, cli: 'claude', cwd: repo, msg: 'unchecked dup', before: '', sourceId: 'claude:s:1', evidenceRef: 'ev:1', at: '2026-12-23T09:00:00.000Z' },
  ];
  const res = applyPoints({
    points: [prop({
      id: 'pUncheckedDup',
      eventIds: ['1'],
      target: 'guide',
      signal: 'correction',
      text: 'Check the queue before a deploy.',
      notChecked: ['cat:howto:ops.md'],
    })],
    events: [{ id: '1', pointIds: ['pUncheckedDup'] }],
    messages,
    inboxItems: [],
    files,
    cases: [],
    name: 'cds',
    bank,
  });
  assert.equal(res.plannedIncidents.length, 0);
  assert.equal(res.proposalItems.length, 0);
  assert.ok(res.unsure.some(u => u.text.includes('cat:howto:ops.md')));
  assert.ok((res.unsureBy.get('1') ?? '').includes('cat:howto:ops.md'));
});
