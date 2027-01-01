import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../../testkit.ts';
import { cfg } from '../../infra/config.ts';
import {
  DEFAULT_PROMPTS_DIR,
  askAgy,
  addTokens,
  buildInGroup,
  groupTopicOptions,
  loadLearnPrompts,
  measureRequestBytes,
  parseModelSpec,
  parseScanNdjson,
  parseSortResponse,
  requestByteLimit,
  scanMessages,
  sortDirectives,
  type LearnMessage,
  type SortCtx,
} from './learn-model.ts';
import { type GroupConfig } from '../../entity/group-memory.ts';
import { applyDecisionsBatch } from '../../entity/learn-decisions.ts';
import { recordProposalsWithRefs } from '../../entity/learn-proposals.ts';
import { ROOT } from '../../infra/roots.ts';
import { loadFiles } from './learn-apply.ts';

const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;

function setup() {
  const base = tmp('group-learn-model-');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [] }));
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- Run the smoke test before opening a PR.\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- Check the queue before a deploy.\n');
  writeFileSync(join(dir, 'cases.jsonl'), '');
  writeFileSync(join(dir, 'inbox.jsonl'), '');
  writeFileSync(join(bank, 'me.md'), '# How I work (me.md)\n\n- Keep replies short.\n');
  return { base, bank, repo, dir };
}

const msg = (n: number, repo: string, text: string, before: string = ''): LearnMessage => ({ n, ms: 1000 + n, d: '2026-12-23T00:00', cli: 'claude', cwd: repo, before, msg: text, sourceId: `claude:s:${n}`, evidenceRef: `ev:${String(n).padStart(16, '0')}` });

const makeProposal = (overrides = {}) => ({
  id: 'p1',
  kind: 'proposal',
  evidenceIds: ['ev:0000000000000001'],
  reason: 'Lần sau agent sẽ làm đúng.',
  op: 'add',
  target: 'guide',
  before: '',
  text: 'Check the setting before asking.',
  section: 'Rules',
  answers: ['yes', 'yes', 'yes', 'yes'],
  title: 'Kiểm tra cài đặt',
  situation: 'Agent hỏi khi chưa kiểm tra.',
  rule: 'Kiểm tra trước khi hỏi.',
  recommendation: 'accept',
  ...overrides,
});

const scanLine = (id: string, result: 'keep' | 'skip', reason: string, pages: string[] = [], repos: string[] = []) =>
  JSON.stringify({ id, result, reason, pages, repos });

test('parseScanNdjson accepts valid NDJSON and rejects fences, arrays, bad reasons and missing/duplicate/unknown ids', () => {
  const offered = { pages: ['ops.md'], repos: ['repo'] };
  const ok = parseScanNdjson(`${scanLine('1', 'keep', 'correction')}\n${scanLine('2', 'skip', '')}`, ['1', '2'], offered);
  assert.equal(ok.ok, true);
  assert.equal(ok.results.length, 2);

  assert.equal(parseScanNdjson('', ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(`\`\`\`json\n${scanLine('1', 'skip', '')}\n\`\`\``, ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(`[${scanLine('1', 'skip', '')}]`, ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'skip', 'why'), ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'keep', '   '), ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('9', 'skip', ''), ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(`${scanLine('1', 'skip', '')}\n${scanLine('1', 'skip', '')}`, ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'skip', ''), ['1', '2'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'skip', '', ['ops.md'], []), ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'keep', 'why', [], []).replace('"pages":[]', '"pages":"ops.md"'), ['1'], offered).ok, false);
  assert.equal(parseScanNdjson(scanLine('1', 'keep', 'why', [], []).replace(',"repos":[]', ''), ['1'], offered).ok, false);
});

test('parseScanNdjson dedupes names, drops unknown names with a log and caps picked pages', () => {
  const offered = { pages: ['ops.md', 'deploy.md'], repos: ['repo'] };
  const ok = parseScanNdjson(`${scanLine('1', 'keep', 'correction', ['ops.md', 'ops.md'], ['repo', 'repo'])}\n${scanLine('2', 'skip', '')}`, ['1', '2'], offered);
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.deepEqual(ok.results[0].pages, ['ops.md']);
  assert.deepEqual(ok.results[0].repos, ['repo']);
  assert.deepEqual(ok.results[1].pages, []);
  assert.deepEqual(ok.results[1].repos, []);

  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
  try {
    const dropped = parseScanNdjson(scanLine('1', 'keep', 'correction', ['ops.md', 'ghost.md'], ['ghost-repo']), ['1'], offered);
    assert.equal(dropped.ok, true);
    if (dropped.ok) {
      assert.deepEqual(dropped.results[0].pages, ['ops.md']);
      assert.deepEqual(dropped.results[0].repos, []);
    }
  } finally {
    console.error = origErr;
  }
  assert.ok(errs.some(e => e.includes('ghost.md')));
  assert.ok(errs.some(e => e.includes('ghost-repo')));

  const prevMax = process.env.BANK_GROUP_LEARN_SCAN_PAGES_MAX;
  process.env.BANK_GROUP_LEARN_SCAN_PAGES_MAX = '1';
  try {
    const capped = parseScanNdjson(scanLine('1', 'keep', 'correction', ['deploy.md', 'ops.md'], []), ['1'], offered);
    assert.equal(capped.ok, true);
    if (capped.ok) assert.deepEqual(capped.results[0].pages, ['deploy.md']);
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_SCAN_PAGES_MAX;
    else process.env.BANK_GROUP_LEARN_SCAN_PAGES_MAX = prevMax;
  }
});

test('parseSortResponse validates links, kinds, proposals, new howto guidePointer and follow-up requests', () => {
  const baseCtx = {
    eventIds: ['1'],
    evidenceIds: new Set(['ev:0000000000000001', 'cat:me', 'cat:guide', 'dec:2026-12-20#1']),
    catalogIds: new Set(['cat:me', 'cat:guide']),
    ruleIds: new Set(['guide#L3']),
    targetIds: new Set(['me', 'guide', 'howto:ops.md']),
    group: 'cds',
    otherGroups: ['beta'],
    inboxEventIds: new Set(['i1']),
    allowFollowup: true,
  };

  const valid = parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal()],
    requests: [],
  }), baseCtx);
  assert.equal(valid.ok, true);

  const badRec = parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ answers: ['yes', 'yes', 'unknown', 'yes'], recommendation: 'accept' })],
    requests: [],
  }), baseCtx);
  assert.equal(badRec.ok, false);

  const badHowto = parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ target: 'howto:deploy-check.md' })],
    requests: [],
  }), baseCtx);
  assert.equal(badHowto.ok, false);

  const okHowto = parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({
      target: 'howto:deploy-check.md',
      guidePointer: '- When deploying, read `deploy-check.md` first.',
    })],
    requests: [],
  }), baseCtx);
  assert.equal(okHowto.ok, true);

  const longPathHowto = parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({
      target: 'howto:deploy-check.md',
      guidePointer: '- When deploying, read ~/bank/groups/cds/howto/deploy-check.md first.',
    })],
    requests: [],
  }), baseCtx);
  assert.equal(longPathHowto.ok, false);

  for (const badPointer of [
    '- When , read `deploy-check.md` first.',
    '- When    , read `deploy-check.md` first.',
    '- When deploying\nnow, read `deploy-check.md` first.',
    '- When deploying\r\nnow, read `deploy-check.md` first.',
  ]) {
    const res = parseSortResponse(JSON.stringify({
      events: [{ id: '1', pointIds: ['p1'] }],
      points: [makeProposal({
        target: 'howto:deploy-check.md',
        guidePointer: badPointer,
      })],
      requests: [],
    }), baseCtx);
    assert.equal(res.ok, false, JSON.stringify(badPointer));
  }

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ op: 'edit', before: '' })],
    requests: [],
  }), baseCtx).ok, false);
  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ op: 'add', before: '- Old.' })],
    requests: [],
  }), baseCtx).ok, false);
  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ op: 'delete', before: '- Old.', text: '- Old.' })],
    requests: [],
  }), baseCtx).ok, false);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ id: 'p1' }), makeProposal({ id: 'p2' })],
    requests: [],
  }), baseCtx).ok, false);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ evidenceIds: ['ev:invented'] })],
    requests: [],
  }), baseCtx).ok, false);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: 'i1', pointIds: ['p1'] }],
    points: [{ id: 'p1', kind: 'other_group', group: 'beta', evidenceIds: [], reason: 'Khác nhóm.' }],
    requests: [],
  }), { ...baseCtx, eventIds: ['i1'] }).ok, false);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal()],
    requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Already in me?' }],
  }), baseCtx).ok, false);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần kiểm tra me.md.' }],
    requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Already in me?' }],
  }), baseCtx).ok, true);

  assert.equal(parseSortResponse(JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần kiểm tra me.md.' }],
    requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Already in me?' }],
  }), { ...baseCtx, allowFollowup: false }).ok, false);
});

test('loadLearnPrompts embeds lesson.md in scan and sort prompts', () => {
  const lesson = readFileSync(join(DEFAULT_PROMPTS_DIR, 'lesson.md'), 'utf8').trimEnd();
  const { scan, sort } = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  assert.ok(scan.includes(lesson));
  assert.ok(sort.includes(lesson));
  assert.ok(!scan.includes('{lesson}'));
  assert.ok(!sort.includes('{lesson}'));
});

test('scanMessages retries invalid NDJSON within learn_validation_retries and reports oversized singleton', async () => {
  const { repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  let calls = 0;
  const res = await scanMessages({
    messages: [msg(1, repo, 'always run lint')],
    group,
    topics: ['ops.md'],
    repos: ['repo'],
    scanProse: prompts.scan,
    scanSpec: { cli: 'claude', model: 'm' },
    ask: async () => {
      calls++;
      if (calls === 1) return { text: 'not ndjson', cost: 0.01 };
      return { text: scanLine('1', 'keep', 'durable lint rule'), cost: 0.01 };
    },
  });
  assert.equal(calls, 2);
  assert.equal(res.flags.length, 1);
  assert.equal(res.unprocessed.length, 0);

  const origErr = console.error;
  console.error = () => {};
  const prevMax = process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = '4000';
  let askCalled = 0;
  try {
    const over = await scanMessages({
      messages: [msg(2, repo, 'x'.repeat(5000)), msg(3, repo, 'tiny ok')],
      group,
      topics: ['ops.md'],
      repos: ['repo'],
      scanProse: prompts.scan,
      scanSpec: { cli: 'claude', model: 'm' },
      ask: async () => {
        askCalled++;
        return { text: scanLine('3', 'skip', ''), cost: 0 };
      },
    });
    assert.equal(askCalled, 1);
    assert.equal(over.unprocessed.length, 1);
    assert.equal(over.unprocessed[0].code, 'oversized_singleton');
    assert.equal(over.unprocessed[0].n, 2);
  } finally {
    console.error = origErr;
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = prevMax;
  }
});

test('sortDirectives preserves resolved point and both links during follow-up and marks unfit evidence notChecked', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'two lessons in one')];
  const flags = [{ n: 1, words: 'two lessons in one', lesson: 'two lessons', pages: [], repos: [] }];
  let callNum = 0;
  const res = await sortDirectives({
    name: 'cds',
    bank,
    group,
    messages,
    flags,
    inboxItems: [],
    files,
    cases: [],
    sortProse: prompts.sort,
    sortSpec: { cli: 'claude', model: 'm' },
    ask: async () => {
      callNum++;
      if (callNum === 1) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1', 'p2'] }],
            points: [
              makeProposal({ id: 'p1', text: 'First rule.' }),
              { id: 'p2', kind: 'unclear', evidenceIds: [], reason: 'Cần xem me.md.' },
            ],
            requests: [{ pointId: 'p2', evidenceId: 'cat:me', question: 'Already covered in me.md?' }],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p2'] }],
          points: [
            makeProposal({ id: 'p2', text: 'Second rule.' }),
          ],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(callNum, 2);
  assert.deepEqual(res.events, [{ id: '1', pointIds: ['p1', 'p2'] }]);
  assert.equal(res.points.length, 2);
  const firstPoint = res.points.find(p => p.id === 'p1');
  assert.ok(firstPoint);
  assert.equal(firstPoint.text, 'First rule.');
  const secondPoint = res.points.find(p => p.id === 'p2');
  assert.ok(secondPoint);
  assert.equal(secondPoint.text, 'Second rule.');

  const prevEvMax = process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = '10';
  try {
    const resTooBig = await sortDirectives({
      name: 'cds',
      bank,
      group,
      messages,
      flags,
      inboxItems: [],
      files,
      cases: [],
      sortProse: prompts.sort,
      sortSpec: { cli: 'claude', model: 'm' },
      ask: async () => ({
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần xem me.md.' }],
          requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Check me.md?' }],
        }),
        cost: 0,
      }),
    });
    assert.ok(resTooBig.points[0].notChecked?.some(x => x.includes('cat:me')));
  } finally {
    if (prevEvMax === undefined) delete process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = prevEvMax;
  }
});

test('sortDirectives deduplicates identical proposals across chunks and keeps distinct ones separate', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'check first'), msg(2, repo, 'check first again'), msg(3, repo, 'different exception')];
  const flags = messages.map(m => ({ n: m.n, words: m.msg, lesson: m.msg, pages: [], repos: [] }));
  const prevMax = process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS;
  process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS = '1';
  let callNum = 0;
  try {
    const res = await sortDirectives({
      name: 'cds',
      bank,
      group,
      messages,
      flags,
      inboxItems: [],
      files,
      cases: [],
      sortProse: prompts.sort,
      sortSpec: { cli: 'claude', model: 'm' },
      ask: async () => {
        callNum++;
        if (callNum === 1) {
          return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [makeProposal({ id: 'p1', evidenceIds: ['ev:0000000000000001'], text: 'Check setting first.' })], requests: [] }), cost: 0 };
        }
        if (callNum === 2) {
          return { text: JSON.stringify({ events: [{ id: '2', pointIds: ['p1'] }], points: [makeProposal({ id: 'p1', evidenceIds: ['ev:0000000000000002'], text: 'Check setting first.' })], requests: [] }), cost: 0 };
        }
        return { text: JSON.stringify({ events: [{ id: '3', pointIds: ['p1'] }], points: [makeProposal({ id: 'p1', evidenceIds: ['ev:0000000000000003'], text: 'Check setting first except dry runs.' })], requests: [] }), cost: 0 };
      },
    });
    assert.equal(callNum, 3);
    assert.equal(res.points.length, 2);
    const merged = res.points.find(p => p.text === 'Check setting first.');
    assert.ok(merged);
    assert.deepEqual(merged.eventIds, ['1', '2']);
    assert.deepEqual(merged.evidenceIds, ['ev:0000000000000001', 'ev:0000000000000002']);
    const distinct = res.points.find(p => p.text === 'Check setting first except dry runs.');
    assert.ok(distinct);
    assert.deepEqual(distinct.eventIds, ['3']);
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS;
    else process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS = prevMax;
  }
});

test('sortDirectives captures checkedCorrectionIds per chunk before merging proposals with different signals', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const priorDecisions = [{
    day: '2026-12-20',
    number: 1,
    op: 'add',
    targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: '- Run the smoke test before opening a PR.' }],
    decision: { status: 'accepted', at: '2026-12-20T09:00:00.000Z' },
  }];
  const messages = [
    { ...msg(1, repo, 'check first'), at: '2026-12-23T10:00:00.000Z' },
    { ...msg(2, repo, 'check first again'), at: '2026-12-23T11:00:00.000Z' },
  ];
  const flags = messages.map(m => ({ n: m.n, words: m.msg, lesson: m.msg, pages: [], repos: [] }));
  const prevMax = process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS;
  process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS = '1';
  try {
    const runCase = async (signals: [string, string]) => {
      let callNum = 0;
      return sortDirectives({
        name: 'cds',
        bank,
        group,
        messages,
        flags,
        inboxItems: [],
        files,
        cases: [],
        priorDecisions,
        sortProse: prompts.sort,
        sortSpec: { cli: 'claude', model: 'm' },
        ask: async () => {
          const idx = callNum++;
          const evId = String(idx + 1);
          const evRef = `ev:${evId.padStart(16, '0')}`;
          return {
            text: JSON.stringify({
              events: [{ id: evId, pointIds: ['p1'] }],
              points: [makeProposal({ id: 'p1', signal: signals[idx], evidenceIds: [evRef], text: 'Check setting first.' })],
              requests: [],
            }),
            cost: 0,
          };
        },
      });
    };

    const corrFirst = await runCase(['correction', 'reminder']);
    assert.deepEqual(corrFirst.checkedCorrectionIds, ['1']);
    const remFirst = await runCase(['reminder', 'correction']);
    assert.deepEqual(remFirst.checkedCorrectionIds, ['2']);
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS;
    else process.env.BANK_GROUP_LEARN_SORT_MAX_ITEMS = prevMax;
  }
});

test('measureRequestBytes accounts for agy JSON framing and requestByteLimit caps at 191580', () => {
  const prevMax = process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = '300000';
  try {
    assert.equal(requestByteLimit('agy'), 191580);
    assert.equal(requestByteLimit('claude'), 300000);
    const rawBytes = measureRequestBytes('claude', 'sys', 'hi\n"q"');
    const agyBytes = measureRequestBytes('agy', 'sys', 'hi\n"q"');
    assert.ok(agyBytes > rawBytes);
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = prevMax;
  }
});

test('askAgy sends stream-json over stdin within exact serialized limit, refuses oversized payload and passes the Learning signal', () => {
  const binDir = tmp('agy-bin-');
  const stub = join(binDir, 'agy');
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require('node:fs');
const raw = fs.readFileSync(0, 'utf8');
const line = JSON.parse(raw);
const sig = String(process.env.SELENE_LEARN_AGY || '');
const bankVar = String(process.env.BANK_TEST_TOKEN || '');
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: String(line.message.content.length) + ':' + sig + ':' + bankVar, usage: { input_tokens: 1, output_tokens: 2, thinking_tokens: 3, cache_read_tokens: 4, total_tokens: 10 } } }) + '\\n');
`);
  chmodSync(stub, 0o755);
  const origPath = process.env.PATH;
  const prevToken = process.env.BANK_TEST_TOKEN;
  const prevSig = process.env.SELENE_LEARN_AGY;
  process.env.PATH = `${binDir}:${origPath || ''}`;
  process.env.BANK_TEST_TOKEN = 'secret';
  delete process.env.SELENE_LEARN_AGY;
  try {
    const ok = askAgy({ model: scanModel, system: 'sys', input: 'hello' });
    assert.equal(ok.tokens.total, 10);
    assert.match(ok.text, /:1:$/);
    assert.throws(() => askAgy({ model: scanModel, system: 'sys', input: 'a'.repeat(192000) }), /agy message is \d+ bytes/);
  } finally {
    process.env.PATH = origPath;
    if (prevToken === undefined) delete process.env.BANK_TEST_TOKEN;
    else process.env.BANK_TEST_TOKEN = prevToken;
    if (prevSig === undefined) delete process.env.SELENE_LEARN_AGY;
    else process.env.SELENE_LEARN_AGY = prevSig;
  }
});

test('addTokens sums token counters and handles null', () => {
  assert.equal(addTokens(null, null), null);
  assert.deepEqual(addTokens({ input: 2, total: 2 }, { input: 3, output: 1, total: 4 }), {
    input: 5, output: 1, thinking: 0, cacheRead: 0, total: 6,
  });
});

test('follow-up budget probe includes Unresolved points per event line', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'check me.md before adding rule')];
  const flags = [{ n: 1, words: 'check me.md before adding rule', lesson: 'check me.md', pages: [], repos: [] }];
  const system = prompts.sort.replaceAll('{group}', 'cds').replaceAll('{guide_max_chars}', String(cfg('group_memory.guide_max_chars')));

  const meText = 'x'.repeat(4000);
  writeFileSync(join(bank, 'me.md'), meText);
  let capturedInput = '';
  let callNum = 0;
  await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      callNum++;
      if (callNum === 1) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Need me.md.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Covered?' }],
          }),
          cost: 0,
        };
      }
      capturedInput = req.input;
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Still unclear.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  const fullBytes = measureRequestBytes('claude', system, capturedInput);
  const unresolvedLine = capturedInput.split('\n').find(l => l.startsWith('Unresolved points per event:'));
  assert.ok(unresolvedLine, 'expected Unresolved points per event line in follow-up input');
  const limitBetween = fullBytes - 1;
  assert.ok(limitBetween > fullBytes - Buffer.byteLength(unresolvedLine, 'utf8'));

  const prevMax = process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = String(limitBetween);
  let callsBounded = 0;
  try {
    const resBounded = await sortDirectives({
      name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        callsBounded++;
        assert.ok(measureRequestBytes('claude', req.system, req.input) <= limitBetween, 'request exceeded byte limit');
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Need me.md.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Covered?' }],
          }),
          cost: 0,
        };
      },
    });
    assert.equal(callsBounded, 1);
    assert.ok(resBounded.points[0].notChecked?.some(x => x.includes('cat:me')));
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = prevMax;
  }
});

test('bot files (SOUL.md/MEMORY.md) are indexed in catalog, absent skipped, unreadable warned', async () => {
  const { base, bank, repo } = setup();
  const botOk = join(base, 'bot-ok');
  const botBad = join(base, 'bot-bad');
  const botMissing = join(base, 'bot-missing');
  mkdirSync(botOk, { recursive: true });
  writeFileSync(join(botOk, 'SOUL.md'), 'soul text\n');
  mkdirSync(join(botBad, 'MEMORY.md'), { recursive: true });

  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  let sortInput = '';
  try {
    const files = loadFiles('cds', bank);
    const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
    await sortDirectives({
      name: 'cds',
      bank,
      group: { name: 'cds', repos: [repo], bots: [botOk, botBad, botMissing], autoApply: false },
      messages: [msg(1, repo, 'check bot')],
      flags: [{ n: 1, words: 'check bot', lesson: 'check bot', pages: [], repos: [] }],
      inboxItems: [],
      files,
      cases: [],
      sortProse: prompts.sort,
      sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        sortInput = req.input;
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'no change' }],
            requests: [],
          }),
          cost: 0,
        };
      },
    });
  } finally {
    console.error = origErr;
  }
  assert.ok(sortInput.includes('cat:bot:0:SOUL.md'));
  assert.equal(sortInput.includes('bot-missing'), false);
  assert.ok(errs.some(e => e.includes(join(botBad, 'MEMORY.md'))));
});

test('prompt and model spec validation rejects missing/empty lesson.md, unknown placeholders, unknown CLI and empty model', () => {
  const { base } = setup();
  const makeDir = (name: string, files: Record<string, string>) => {
    const d = join(base, name);
    mkdirSync(d, { recursive: true });
    for (const [f, content] of Object.entries(files)) writeFileSync(join(d, f), content);
    return d;
  };
  assert.throws(() => loadLearnPrompts(makeDir('p1', { 'scan.md': 's', 'sort.md': 't' })), /lesson\.md/);
  assert.throws(() => loadLearnPrompts(makeDir('p2', { 'lesson.md': '  \n', 'scan.md': 's', 'sort.md': 't' })), /lesson\.md/);
  assert.throws(() => loadLearnPrompts(makeDir('p3', { 'lesson.md': '{nope}', 'scan.md': 's', 'sort.md': 't' })), /\{nope\}/);
  assert.throws(() => loadLearnPrompts(makeDir('p4', { 'lesson.md': 'ok', 'scan.md': '{bogus}', 'sort.md': 't' })), /\{bogus\}/);
  assert.throws(() => loadLearnPrompts(makeDir('p5', { 'lesson.md': 'ok', 'scan.md': 's', 'sort.md': '{bad_key}' })), /\{bad_key\}/);

  assert.throws(() => parseModelSpec('bogus:x', 'group_memory.learn_scan_model'), /unknown CLI "bogus"/);
  assert.throws(() => parseModelSpec('claude:', 'group_memory.learn_sort_model'), /empty model/);
  assert.throws(() => parseModelSpec('   ', 'group_memory.learn_scan_model'), /empty model/);
});

test('repo docs catalog includes deduplicated AGENTS.md/CLAUDE.md and rejects symlinks outside repo root', async () => {
  const { base, bank, repo } = setup();
  const outside = join(base, 'outside-secret.md');
  writeFileSync(outside, 'OUTSIDE_SYMLINK_SECRET\n');
  const agentsCanary = 'AGENTS_DOC_CANARY_9911';
  writeFileSync(join(repo, 'AGENTS.md'), `# Agents\n\n${agentsCanary}\n`);
  writeFileSync(join(repo, 'CLAUDE.md'), `# Agents\n\n${agentsCanary}\n`);

  const repo2 = join(base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  symlinkSync(outside, join(repo2, 'AGENTS.md'));
  const claude2Canary = 'CLAUDE_DOC_CANARY_2233';
  writeFileSync(join(repo2, 'CLAUDE.md'), `# Repo2\n\n${claude2Canary}\n`);

  let sortInput = '';
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  await sortDirectives({
    name: 'cds',
    bank,
    group: { name: 'cds', repos: [repo, repo2], bots: [], autoApply: false },
    messages: [msg(1, repo, 'check repo docs')],
    flags: [{ n: 1, words: 'check repo docs', lesson: 'check repo docs', pages: [], repos: ['repo', 'repo2'] }],
    inboxItems: [],
    files,
    cases: [],
    sortProse: prompts.sort,
    sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      sortInput = req.input;
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'already documented' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });

  assert.ok(sortInput.includes('cat:repo:0:AGENTS.md'));
  assert.equal(sortInput.includes('cat:repo:1:CLAUDE.md') && sortInput.includes('# repo doc repo/CLAUDE.md'), false);
  assert.equal((sortInput.match(new RegExp(agentsCanary, 'g')) || []).length, 1);
  assert.ok(sortInput.includes(claude2Canary));
  assert.equal(sortInput.includes('OUTSIDE_SYMLINK_SECRET'), false);
});

test('sortDirectives sends each rule once, marked with its id beside the line, so the model can cite existing rules', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'you forgot the smoke test again')];
  const flags = [{ n: 1, words: 'you forgot the smoke test again', lesson: 'repeat smoke test', pages: ['ops.md'], repos: [] }];
  let sortInput = '';
  const res = await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files,
    cases: [
      { rule: 'Skip lint once.', date: '2026-12-20T10:00:00.000Z' },
      { at: '2026-12-21T10:00:00.000Z', droppedAt: '2026-12-21T10:00:00.000Z', text: '- Legacy skip.', lesson: 'Legacy skip.', count: 1, status: 'dropped' },
    ],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      sortInput = req.input;
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['r1'] }],
          points: [{ id: 'r1', kind: 'repeat', signal: 'correction', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'Đã có quy tắc.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(res.points.length, 1);
  assert.ok(sortInput.includes('[guide#L3] - Run the smoke test before opening a PR.'), sortInput);
  assert.ok(sortInput.includes('[me#L3] - Keep replies short.'), sortInput);
  assert.ok(sortInput.includes('[howto:ops.md#L3] - Check the queue before a deploy.'), sortInput);
  for (const rule of ['- Run the smoke test before opening a PR.', '- Keep replies short.', '- Check the queue before a deploy.']) {
    assert.equal(sortInput.split(rule).length - 1, 1, sortInput);
  }
  assert.equal(sortInput.includes('# rule ids'), false, sortInput);
  assert.ok(sortInput.includes('- Skip lint once.'), sortInput);
  assert.ok(sortInput.includes('- Legacy skip.'), sortInput);
});

test('parseSortResponse validates optional repeat cause and preserves valid value', () => {
  const ctx: SortCtx = {
    eventIds: ['1'],
    evidenceIds: new Set(),
    catalogIds: new Set(),
    ruleIds: new Set(['guide#L3']),
    targetIds: new Set(['me', 'guide']),
    group: 'cds',
    otherGroups: [],
    inboxEventIds: new Set(),
    allowFollowup: false,
  };
  const makeRepeat = (extra: Record<string, unknown>) => JSON.stringify({
    events: [{ id: '1', pointIds: ['r1'] }],
    points: [{ id: 'r1', kind: 'repeat', signal: 'correction', existingRuleId: 'guide#L3', evidenceIds: [], reason: 'repeated', ...extra }],
    requests: [],
  });

  assert.equal(parseSortResponse(makeRepeat({}), ctx).ok, true);
  assert.equal(parseSortResponse(makeRepeat({ cause: null }), ctx).ok, true);
  const valid = parseSortResponse(makeRepeat({ cause: 'violation' }), ctx);
  assert.equal(valid.ok, true);
  assert.equal(valid.points[0].cause, 'violation');
  assert.equal(parseSortResponse(makeRepeat({ cause: 'not_applicable' }), ctx).ok, true);
  assert.equal(parseSortResponse(makeRepeat({ cause: 'unknown' }), ctx).ok, true);

  const invalid = parseSortResponse(makeRepeat({ cause: 'guess' }), ctx);
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some(e => e.includes('repeat cause must be violation|unknown|not_applicable')));
});

test('parseSortResponse normalizes an add proposal section and rejects a missing or invalid one', () => {
  const ctx: SortCtx = {
    eventIds: ['1'],
    evidenceIds: new Set(['ev:0000000000000001']),
    catalogIds: new Set(),
    ruleIds: new Set(),
    targetIds: new Set(['me', 'guide']),
    group: 'cds',
    otherGroups: [],
    inboxEventIds: new Set(),
    allowFollowup: false,
  };
  const response = (section: unknown) => JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal({ section })],
    requests: [],
  });

  const ok = parseSortResponse(response('  ## Rules  '), ctx);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.points[0].section, 'Rules');

  const none = parseSortResponse(JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [makeProposal({ section: undefined })], requests: [] }), ctx);
  assert.equal(none.ok, false);
  if (!none.ok) assert.ok(none.errors.some(e => e.includes('add proposal requires a non-empty section')));

  for (const bad of [42, '', '   ', '###  ']) {
    assert.equal(parseSortResponse(response(bad), ctx).ok, false, String(bad));
  }
});

test('parseSortResponse requires a section for edit and delete proposals too', () => {
  const ctx: SortCtx = {
    eventIds: ['1'],
    evidenceIds: new Set(['ev:0000000000000001']),
    catalogIds: new Set(),
    ruleIds: new Set(),
    targetIds: new Set(['me', 'guide']),
    group: 'cds',
    otherGroups: [],
    inboxEventIds: new Set(),
    allowFollowup: false,
  };
  const response = (point: Record<string, unknown>) => JSON.stringify({
    events: [{ id: '1', pointIds: ['p1'] }],
    points: [makeProposal(point)],
    requests: [],
  });

  for (const op of ['edit', 'delete']) {
    const fields = op === 'edit' ? { before: '- Old.', text: '- New.' } : { before: '- Old.', text: '' };
    const missing = parseSortResponse(response({ op, ...fields, section: undefined }), ctx);
    assert.equal(missing.ok, false, op);
    if (!missing.ok) assert.ok(missing.errors.some(e => e.includes(`${op} proposal requires a non-empty section`)), op);
    for (const bad of [42, '', '   ', '###  ']) {
      assert.equal(parseSortResponse(response({ op, ...fields, section: bad }), ctx).ok, false, `${op} ${String(bad)}`);
    }
    const ok = parseSortResponse(response({ op, ...fields, section: '  ## Rules ' }), ctx);
    assert.equal(ok.ok, true, op);
    if (ok.ok) assert.equal(ok.points[0].section, 'Rules', op);
  }
});

test('framework prompt files are catalogued on demand, absent from the base request, and follow-ups stay under the byte limit', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'check bot protocol')];
  const flags = [{ n: 1, words: 'check bot protocol', lesson: 'check bot protocol', pages: [], repos: [] }];
  const botDoc = readFileSync(join(ROOT, 'prompts', 'bots', 'bot.md'), 'utf8');
  const marker = botDoc.split('\n').map(l => l.trim()).sort((a, b) => b.length - a.length)[0];
  assert.ok(marker && marker.length > 20);
  const inputs: string[] = [];
  let system = '';
  let callNum = 0;
  const res = await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      callNum++;
      system = req.system;
      inputs.push(req.input);
      assert.ok(measureRequestBytes('claude', req.system, req.input) <= requestByteLimit('claude'));
      if (callNum === 1) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần xem bot.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:framework:prompts/bots/bot.md', question: 'Bot already has this rule?' }],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'repeat', signal: 'reminder', existingRuleId: null, evidenceIds: [], reason: 'Bot đã có quy tắc.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(callNum, 2);
  assert.ok(inputs[0].includes('- cat:framework:prompts/bots/bot.md: prompts/bots/bot.md'));
  assert.equal(inputs[0].includes(marker), false);
  assert.ok(inputs[1].includes(marker));
  assert.equal(res.points.length, 1);
  assert.equal(res.points[0].kind, 'repeat');

  const baseBytes = measureRequestBytes('claude', system, inputs[0]);
  const prevMax = process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = String(baseBytes);
  let boundedCalls = 0;
  try {
    const bounded = await sortDirectives({
      name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        boundedCalls++;
        assert.ok(measureRequestBytes('claude', req.system, req.input) <= baseBytes, 'request exceeded byte limit');
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần xem bot.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:framework:prompts/bots/bot.md', question: 'Bot already has this rule?' }],
          }),
          cost: 0,
        };
      },
    });
    assert.equal(boundedCalls, 1);
    assert.ok(bounded.points[0].notChecked?.some(x => x.includes('cat:framework:prompts/bots/bot.md')));
  } finally {
    if (prevMax === undefined) delete process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_REQUEST_MAX_BYTES = prevMax;
  }
});

test('sort request carries only chosen topic pages and chosen repo docs; an unrelated page adds only its topic and catalog line', async () => {
  const { base, bank, repo, dir } = setup();
  const repo2 = join(base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  writeFileSync(join(repo2, 'AGENTS.md'), '# Repo2\n\nREPO2_DOC_CANARY_993\n');
  const repoDocCanary = 'REPO_DOC_CANARY_882';
  writeFileSync(join(repo, 'AGENTS.md'), `# Agents\n\n${repoDocCanary}\n`);
  const group: GroupConfig = { name: 'cds', repos: [repo, repo2], bots: [], autoApply: false };
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'ops rule')];
  const flags = [{ n: 1, words: 'ops rule', lesson: 'ops', pages: ['ops.md'], repos: ['repo'] }];
  const runCapture = async (files: ReturnType<typeof loadFiles>) => {
    let input = '';
    await sortDirectives({
      name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        input = req.input;
        return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'không đổi.' }], requests: [] }), cost: 0 };
      },
    });
    return input;
  };
  const input1 = await runCapture(loadFiles('cds', bank));
  assert.ok(input1.includes('Check the queue before a deploy.'));
  assert.ok(input1.includes(repoDocCanary));
  assert.ok(input1.includes('- howto:ops.md'));
  assert.ok(input1.includes('- cat:howto:ops.md: howto/ops.md'));
  assert.equal(input1.includes('REPO2_DOC_CANARY_993'), false);
  assert.ok(input1.includes('cat:repo:1:AGENTS.md'));

  const extraContent = 'EXTRA_PAGE_RULE_CANARY_771';
  writeFileSync(join(dir, 'howto', 'extra.md'), `# Extra\n\n- ${extraContent}\n`);
  const input2 = await runCapture(loadFiles('cds', bank));
  assert.equal(input2.includes(extraContent), false);
  const lineCounts = (text: string) => {
    const m = new Map<string, number>();
    for (const l of text.split('\n')) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const c1 = lineCounts(input1), c2 = lineCounts(input2);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [l, n] of c2) for (let i = 0; i < n - (c1.get(l) ?? 0); i++) added.push(l);
  for (const [l, n] of c1) for (let i = 0; i < n - (c2.get(l) ?? 0); i++) removed.push(l);
  assert.deepEqual(removed, []);
  assert.deepEqual(added.sort(), ['- cat:howto:extra.md: howto/extra.md', '- howto:extra.md']);
});

test('identical repo docs in two repos are deduplicated only inside the selected batch', async () => {
  const { base, bank, repo } = setup();
  const repo2 = join(base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  const canary = 'SHARED_REPO_DOC_CANARY_451';
  writeFileSync(join(repo, 'AGENTS.md'), `# Agents\n\n${canary}\n`);
  writeFileSync(join(repo2, 'AGENTS.md'), `# Agents\n\n${canary}\n`);
  const group: GroupConfig = { name: 'cds', repos: [repo, repo2], bots: [], autoApply: false };
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const files = loadFiles('cds', bank);
  const capture = async (repos: string[]) => {
    let input = '';
    await sortDirectives({
      name: 'cds', bank, group, messages: [msg(1, repo2, 'repo two rule')],
      flags: [{ n: 1, words: 'repo two rule', lesson: 'repo two', pages: [], repos }],
      inboxItems: [], files, cases: [],
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        input = req.input;
        return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'no change' }], requests: [] }), cost: 0 };
      },
    });
    return input;
  };
  const secondOnly = await capture(['repo2']);
  assert.ok(secondOnly.includes(canary), secondOnly);
  assert.equal(secondOnly.includes('# repo doc repo/AGENTS.md'), false);
  const both = await capture(['repo', 'repo2']);
  assert.equal((both.match(new RegExp(canary, 'g')) || []).length, 1);
});

test('a follow-up request for an unchosen repo doc is served in follow-up within the evidence limit', async () => {
  const { base, bank, repo } = setup();
  const repo2 = join(base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  const repoCanary = 'CHOSEN_REPO_DOC_CANARY_733';
  const repo2Canary = 'UNCHOSEN_REPO_DOC_CANARY_516';
  writeFileSync(join(repo, 'AGENTS.md'), `# Agents\n\n${repoCanary}\n`);
  writeFileSync(join(repo2, 'AGENTS.md'), `# Agents\n\n${repo2Canary}\n`);
  const group: GroupConfig = { name: 'cds', repos: [repo, repo2], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const inputs: string[] = [];
  const res = await sortDirectives({
    name: 'cds', bank, group, messages: [msg(1, repo, 'chosen repo rule')],
    flags: [{ n: 1, words: 'chosen repo rule', lesson: 'chosen repo', pages: [], repos: ['repo'] }],
    inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      inputs.push(req.input);
      if (inputs.length === 1) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Need the other repo doc.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:repo:1:AGENTS.md', question: 'Does repo2 require this?' }],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [{ id: 'p1', kind: 'unclear', evidenceIds: ['cat:repo:1:AGENTS.md'], reason: 'Checked repo2 doc.' }],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].includes(repo2Canary), false, inputs[0]);
  assert.equal(inputs[0].includes(repoCanary), true, inputs[0]);
  assert.equal(inputs[1].includes(repo2Canary), true, inputs[1]);
  assert.equal(res.points[0].notChecked, undefined);
});

test('groupTopicOptions extracts howto guide lines, falls back to bare names, and avoids partial or non-howto matches', () => {
  const { bank, dir } = setup();
  writeFileSync(join(dir, 'howto', 'dbt.md'), '# dbt\n');
  writeFileSync(join(dir, 'howto', 'dbt-catalogue.md'), '# dbt catalogue\n');
  writeFileSync(join(dir, 'howto', 'unlisted.md'), '# unlisted\n');
  writeFileSync(join(dir, 'howto', 'plain.md'), '# plain\n');
  writeFileSync(join(dir, 'guide.md'), [
    '# Guide',
    '',
    '- When working on repo relations, read `groups/cds/repo-relations.md`.',
    '- For dbt/AGENTS.md conventions, check foo/dbt.md.',
    '- When querying models, read `dbt-catalogue.md`.',
    '- For queue checks, read `ops.md`.',
    '- When using plain.md helpers, keep queries bounded.',
    '',
  ].join('\n'));
  const files = loadFiles('cds', bank);
  const options = groupTopicOptions(files);
  assert.deepEqual(options, [
    { name: 'dbt-catalogue.md', line: 'When querying models, read `dbt-catalogue.md`.' },
    { name: 'dbt.md', line: 'dbt.md' },
    { name: 'ops.md', line: 'For queue checks, read `ops.md`.' },
    { name: 'plain.md', line: 'When using plain.md helpers, keep queries bounded.' },
    { name: 'unlisted.md', line: 'unlisted.md' },
  ]);
});

test('a new topic page accepted into a guide offers scan the whole guide line for it', async () => {
  const { bank, repo } = setup();
  const pointer = '- When deploying, read `deploy-check.md` first.';
  const day = '2026-12-22';
  const at = '2026-12-22T09:00:00.000Z';
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [
      { group: 'cds', target: 'groups/cds/howto/deploy-check.md', before: '', text: '- Verify staging health before prod.' },
      { group: 'cds', target: 'groups/cds/guide.md', before: '', text: pointer },
    ],
    guidePointer: pointer,
  }], { bank, now: at });
  assert.equal(applyDecisionsBatch(day, { numbers: [1], status: 'accepted', at }, { bank }).ok, true);
  assert.equal(
    readFileSync(join(bank, 'groups', 'cds', 'guide.md'), 'utf8'),
    '# Guide\n\n- Run the smoke test before opening a PR.\n\n## Topic pages in `~/bank/groups/cds/howto/`\n- When deploying, read `deploy-check.md` first.\n'
  );

  const options = groupTopicOptions(loadFiles('cds', bank));
  assert.deepEqual(options.find(o => o.name === 'deploy-check.md'), {
    name: 'deploy-check.md',
    line: 'When deploying, read `deploy-check.md` first.',
  });

  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const captured: string[] = [];
  await scanMessages({
    messages: [msg(1, repo, 'deploy check')],
    group,
    topics: options,
    repos: ['repo'],
    scanProse: loadLearnPrompts(DEFAULT_PROMPTS_DIR).scan,
    scanSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      captured.push(req.input);
      return { text: scanLine('1', 'keep', 'deploy check', ['deploy-check.md'], ['repo']), cost: 0 };
    },
  });
  assert.equal(captured.length, 1);
  assert.ok(captured[0].includes('- When deploying, read `deploy-check.md` first.'), captured[0]);
});

test('scanMessages renders topic guide lines under # Topics and validates returned bare filenames', async () => {
  const { repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const captured: string[] = [];
  const res = await scanMessages({
    messages: [msg(1, repo, 'check queue before deploy')],
    group,
    topics: [
      { name: 'ops.md', line: 'When deploying, read `ops.md`.' },
      { name: 'ops.md', line: 'When deploying, read `ops.md`.' },
      { name: 'ops.md', line: 'Peer ops guide, read `ops.md`.' },
      { name: 'unlisted.md', line: 'unlisted.md' },
    ],
    repos: ['repo'],
    scanProse: prompts.scan,
    scanSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      captured.push(req.input);
      return { text: scanLine('1', 'keep', 'deploy check', ['ops.md'], ['repo']), cost: 0 };
    },
  });
  assert.equal(captured.length, 1);
  assert.ok(captured[0].includes('- When deploying, read `ops.md`.'), captured[0]);
  assert.ok(captured[0].includes('- Peer ops guide, read `ops.md`.'), captured[0]);
  assert.ok(captured[0].includes('- unlisted.md'), captured[0]);
  assert.equal((captured[0].match(/- When deploying, read `ops\.md`\./g) || []).length, 1);
  assert.equal(captured[0].includes('- - '), false, captured[0]);
  assert.deepEqual(res.flags[0].pages, ['ops.md']);
});

test('a proposal or repeat on an unsent existing page fetches that page in follow-up and is not checked without follow-up', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'check ops queue')];
  const flags = [{ n: 1, words: 'check ops queue', lesson: 'check ops', pages: [], repos: [] }];
  const firstResponse = JSON.stringify({
    events: [{ id: '1', pointIds: ['p1', 'r1'] }],
    points: [
      makeProposal({ id: 'p1', target: 'howto:ops.md', text: 'New ops rule.' }),
      { id: 'r1', kind: 'repeat', signal: 'correction', existingRuleId: 'howto:ops.md#L3', evidenceIds: [], reason: 'Đã có quy tắc.' },
    ],
    requests: [],
  });
  const followupInputs: string[] = [];
  let call = 0;
  const res = await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      call++;
      if (call === 1) return { text: firstResponse, cost: 0 };
      followupInputs.push(req.input);
      return { text: firstResponse, cost: 0 };
    },
  });
  assert.equal(call, 2);
  assert.equal(followupInputs[0].includes('- Check the queue before a deploy.'), true);
  const p1 = res.points.find(p => p.id === 'p1');
  const r1 = res.points.find(p => p.id === 'r1');
  assert.ok(p1 && !(p1.notChecked?.length));
  assert.ok(r1 && !(r1.notChecked?.length));

  const prevEvMax = process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
  process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = '10';
  let budgetCalls = 0;
  try {
    const resNo = await sortDirectives({
      name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async () => { budgetCalls++; return { text: firstResponse, cost: 0 }; },
    });
    assert.equal(budgetCalls, 1);
    const pNo = resNo.points.find(p => p.id === 'p1');
    const rNo = resNo.points.find(p => p.id === 'r1');
    assert.ok(pNo?.notChecked?.some(x => x.includes('cat:howto:ops.md')));
    assert.equal(pNo?.recommendation, 'reject');
    assert.ok(rNo?.notChecked?.some(x => x.includes('cat:howto:ops.md')));
  } finally {
    if (prevEvMax === undefined) delete process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES;
    else process.env.BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES = prevEvMax;
  }

  let stillCalls = 0;
  const resStill = await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async () => {
      stillCalls++;
      if (stillCalls === 1) {
        return {
          text: JSON.stringify({
            events: [{ id: '1', pointIds: ['p1'] }],
            points: [{ id: 'p1', kind: 'unclear', evidenceIds: [], reason: 'Cần kiểm tra.' }],
            requests: [{ pointId: 'p1', evidenceId: 'cat:me', question: 'Trong me.md chưa?' }],
          }),
          cost: 0,
        };
      }
      return {
        text: JSON.stringify({
          events: [{ id: '1', pointIds: ['p1'] }],
          points: [makeProposal({ id: 'p1', target: 'howto:ops.md', text: 'Unsent page rule.', evidenceIds: [] })],
          requests: [],
        }),
        cost: 0,
      };
    },
  });
  assert.equal(stillCalls, 2);
  const stillPoint = resStill.points.find(p => p.id === 'p1');
  assert.ok(stillPoint?.notChecked?.some(x => x.includes('cat:howto:ops.md')));
  assert.equal(stillPoint?.recommendation, 'reject');
});

test('follow-up supplies the unresolved original points and rule ids on the fetched page', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'you did not check the queue')];
  const flags = [{ n: 1, words: 'you did not check the queue', lesson: 'repeat ops queue', pages: [], repos: [] }];
  const response = JSON.stringify({
    events: [{ id: '1', pointIds: ['r1'] }],
    points: [{ id: 'r1', kind: 'repeat', signal: 'correction', cause: 'violation', existingRuleId: 'howto:ops.md#L3', evidenceIds: [], reason: 'Check the queue before a deploy.' }],
    requests: [],
  });
  const inputs: string[] = [];
  await sortDirectives({
    name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases: [],
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      inputs.push(req.input);
      return { text: response, cost: 0 };
    },
  });
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].includes('[howto:ops.md#L3]'), false, inputs[0]);
  assert.ok(inputs[1].includes('[howto:ops.md#L3] - Check the queue before a deploy.'), inputs[1]);
  const pointsLine = inputs[1].split('\n').find(l => l.startsWith('Unresolved points: '));
  assert.ok(pointsLine, inputs[1]);
  const points = JSON.parse(pointsLine.slice('Unresolved points: '.length));
  assert.equal(points.length, 1);
  assert.equal(points[0].id, 'r1');
  assert.equal(points[0].kind, 'repeat');
  assert.equal(points[0].existingRuleId, 'howto:ops.md#L3');
});

test('history keeps the newest copy of a repeated case row in the top entries', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const cases = [
    { rule: '- Skip lint.', date: '2026-12-20T10:00:00.000Z' },
    { rule: '- Skip lint.', date: '2026-12-24T10:00:00.000Z' },
  ];
  let input = '';
  await sortDirectives({
    name: 'cds', bank, group, messages: [msg(1, repo, 'skip lint again')],
    flags: [{ n: 1, words: 'skip lint again', lesson: 'dropped rule', pages: [], repos: [] }],
    inboxItems: [], files, cases,
    sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
    ask: async req => {
      input = req.input;
      return { text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [{ id: 'p1', kind: 'drop', evidenceIds: [], reason: 'no change' }], requests: [] }), cost: 0 };
    },
  });
  const historyLines = input.split('\n').filter(l => l.includes('(rejected at '));
  assert.deepEqual(historyLines, ['- Skip lint. (rejected at 2026-12-24T10:00:00.000Z)']);
});

test('history lists the newest rejected and waiting decisions without accepted ones and keeps only sent decision ids citeable', async () => {
  const { bank, repo } = setup();
  const group: GroupConfig = { name: 'cds', repos: [repo], bots: [], autoApply: false };
  const files = loadFiles('cds', bank);
  const prompts = loadLearnPrompts(DEFAULT_PROMPTS_DIR);
  const messages = [msg(1, repo, 'history check')];
  const flags = [{ n: 1, words: 'history check', lesson: 'history', pages: [], repos: [] }];
  const rejection = (at: string, n: number, text: string) => ({
    day: at.slice(0, 10),
    number: n,
    op: 'add',
    targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: `- ${text}` }],
    decision: { status: 'rejected', at },
  });
  const newest = rejection('2026-12-22T10:00:00.000Z', 1, 'Newest rejected rule NEWEST_41');
  const accepted = {
    day: '2026-12-21', number: 1, op: 'add',
    targets: [{ group: 'cds', target: 'groups/cds/guide.md', before: '', text: '- Accepted rule ACCEPTED_42' }],
    decision: { status: 'accepted', at: '2026-12-21T10:00:00.000Z' },
  };
  const cases = [{ rule: 'Old case rule CASE_43', date: '2026-12-20T10:00:00.000Z' }];
  const oldBase = Array.from({ length: 100 }, (_, i) => rejection(new Date(Date.UTC(2025, 0, 1) + i * 3600000).toISOString(), i + 1, `Old rejected rule OLD_${i}`));
  const extraOld = Array.from({ length: 100 }, (_, i) => rejection(new Date(Date.UTC(2024, 0, 1) + i * 3600000).toISOString(), i + 1, `Older rejected rule OLDER_${i}`));
  const runCaptureHistory = async (priorDecisions: unknown[], replyEvidence: string[] = []) => {
    let input = '';
    const res = await sortDirectives({
      name: 'cds', bank, group, messages, flags, inboxItems: [], files, cases,
      priorDecisions: priorDecisions as never,
      sortProse: prompts.sort, sortSpec: { cli: 'claude', model: 'm' },
      ask: async req => {
        input = req.input;
        return {
          text: JSON.stringify({ events: [{ id: '1', pointIds: ['p1'] }], points: [makeProposal({ id: 'p1', evidenceIds: replyEvidence })], requests: [] }),
          cost: 0,
        };
      },
    });
    return { input, res };
  };
  const historyLines = (input: string) => input.split('# history\n')[1].split('\n\n')[0].split('\n');

  const base = await runCaptureHistory([newest, accepted, ...oldBase], ['dec:2026-12-22#1']);
  assert.equal(base.res.unprocessed.length, 0);
  const lines1 = historyLines(base.input);
  assert.ok(lines1.some(l => l.includes('NEWEST_41')));
  assert.ok(lines1.some(l => l.includes('CASE_43 (rejected at 2026-12-20T10:00:00.000Z)')));
  assert.equal(base.input.includes('ACCEPTED_42'), false);

  const more = await runCaptureHistory([newest, accepted, ...oldBase, ...extraOld], ['dec:2026-12-22#1']);
  assert.equal(more.res.unprocessed.length, 0);
  const lines2 = historyLines(more.input);
  assert.equal(lines2.length, lines1.length);
  assert.ok(lines2.some(l => l.includes('NEWEST_41')));
  assert.equal(lines2.some(l => l.includes('OLDER_0')), false);

  const unsent = extraOld[0];
  const uncited = await runCaptureHistory([newest, accepted, ...oldBase, ...extraOld], [`dec:${unsent.day}#${unsent.number}`]);
  assert.ok(uncited.res.unprocessed.some(u => u.code === 'validation_failed'));
});

test('buildInGroup matches present repo, its subdir and bot paths and skips paths missing on this machine', () => {
  const base = tmp('group-in-group-');
  const repo = join(base, 'repo');
  const sub = join(repo, 'sub');
  const bot = join(base, 'bot');
  mkdirSync(sub, { recursive: true });
  mkdirSync(bot, { recursive: true });
  const missingRepo = join(base, 'absent-machine', 'repo');
  const missingBot = join(base, 'absent-machine', 'bot');

  const mixed = buildInGroup({ name: 'demo', repos: [missingRepo, repo], bots: [missingBot, bot], autoApply: false } as GroupConfig);
  assert.equal(mixed(repo), true);
  assert.equal(mixed(sub), true);
  assert.equal(mixed(bot), true);

  const absent = buildInGroup({ name: 'other', repos: [missingRepo], bots: [missingBot], autoApply: false } as GroupConfig);
  assert.equal(absent(missingRepo), false);
  assert.equal(absent(join(missingRepo, 'nested')), false);
  assert.equal(absent(missingBot), false);
});
