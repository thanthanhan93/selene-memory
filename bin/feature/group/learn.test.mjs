import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mkrepo, put, tmp, SCRIPT, snapshotTree } from '../../testkit.mjs';
import { spawnProc } from '../../testkit/proc.mjs';
import { cfg } from '../../infra/config.mjs';
import { appendInbox, dropLesson, readGroups } from '../../entity/group-memory.mjs';
import { proposalDayPath, readDayProposals } from '../../entity/learn-proposals.mjs';
import { today } from '../../infra/time.mjs';
import { checkData } from '../bank/check.mjs';
import { readOwnerMessages } from '../../entity/owner-messages.mjs';
import { messageFingerprint } from '../../entity/learn-cursor.mjs';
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

const msg = (repo, text) => ({ n: 1, ms: 1000, d: '2026-12-23T00:00', cli: 'claude', cwd: repo, before: '', msg: text });

const seedCursor = (bank, name = 'cds', { lastRunAt = '2026-12-23T00:00:00.000Z', runs = 3, cost = 0, pending = [] } = {}) => {
  const dir = join(bank, '.cache', 'group-learn');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ lastRunAt, cost, runs, pending }) + '\n');
};

const readCasesFile = file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

const askAll = async req => {
  if (req.model === scanModel) return { text: '1 | always run the smoke test | Run the smoke test first.', cost: 0.25 };
  return {
    text: [
      '1 | ADD | guide | Run the smoke test first.',
      'i1 | ADD | howto:ops.md | Do the smoke test before opening a PR.',
      'i2 | ME | Keep replies short.',
    ].join('\n'),
    cost: 0.25,
  };
};

const twoLineInbox = () => [
  JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }),
  JSON.stringify({ at: '2026-12-23T19:10:00.000Z', text: 'keep replies short' }),
].join('\n') + '\n';

test('successful run writes guide, howto, cases, clears processed inbox and writes cursor with report', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 3 });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(res.error, undefined);
  assert.equal(res.cost, 0.5);
  assert.deepEqual(res.changed, ['guide.md', 'howto/ops.md']);
  assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- Run the smoke test first\./);
  assert.match(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), /- Do the smoke test before opening a PR\./);
  const cases = readCasesFile(join(dir, 'cases.jsonl'));
  assert.ok(cases.some(c => c.text === 'always run the smoke test' && c.lesson === 'Run the smoke test first.'));
  assert.ok(cases.some(c => c.text === 'keep replies short' && c.lesson === 'Keep replies short.'));
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(cursor.cost, 0.5);
  assert.equal(cursor.runs, 4);
  assert.deepEqual(cursor.pending, []);
  assert.equal(cursor.seen.length, 1);
  assert.match(cursor.seen[0], /^[0-9a-f]{16}$/);
  assert.match(res.report, /# Learning report cds /);
  assert.match(res.report, /before: \(none\)/);
  assert.match(res.report, /after: - Run the smoke test first\./);
  assert.match(res.report, /owner words: "always run the smoke test"/);
  assert.match(res.report, /me\.md proposal \(not applied\): Keep replies short\./);
});

test('autoApply missing stays propose-only even at runs >= 3 while advancing cursor, clearing inbox and recording cases', async () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  const guideBefore = readFileSync(join(dir, 'guide.md'), 'utf8');
  const howtoBefore = readFileSync(join(dir, 'howto', 'ops.md'), 'utf8');
  const meBefore = readFileSync(join(bank, 'me.md'), 'utf8');
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideBefore);
  assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), howtoBefore);
  assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), meBefore);
  assert.deepEqual(res.changed, []);
  assert.match(res.report, /- guide\.md \(proposed, not applied\)/);
  assert.match(res.report, /- howto\/ops\.md \(proposed, not applied\)/);
  assert.match(res.report, /me\.md proposal \(not applied\): Keep replies short\./);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');
  const cases = readCasesFile(join(dir, 'cases.jsonl'));
  assert.ok(cases.some(c => c.text === 'always run the smoke test' && c.lesson === 'Run the smoke test first.'));
  assert.ok(cases.some(c => c.text === 'keep replies short' && c.lesson === 'Keep replies short.'));
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(cursor.runs, 4);
});

test('autoApply true edits guide and howto with no cursor or runs 3 and never edits me.md', async () => {
  for (const seedRuns of [null, 3]) {
    const { bank, repo, dir } = setup({ autoApply: true });
    writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
    const meBefore = readFileSync(join(bank, 'me.md'), 'utf8');
    if (seedRuns !== null) seedCursor(bank, 'cds', { runs: seedRuns });
    const res = await learnGroup({
      name: 'cds', bank, nowMs: NOW, sinceMs: 0, ask: askAll,
      reader: () => [msg(repo, 'always run the smoke test')],
    });
    assert.equal(res.error, undefined, `runs=${seedRuns}`);
    assert.deepEqual(res.changed, ['guide.md', 'howto/ops.md'], `runs=${seedRuns}`);
    assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- Run the smoke test first\./, `runs=${seedRuns}`);
    assert.match(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), /- Do the smoke test before opening a PR\./, `runs=${seedRuns}`);
    assert.equal(readFileSync(join(bank, 'me.md'), 'utf8'), meBefore, `runs=${seedRuns}`);
    assert.match(res.report, /- guide\.md\n/, `runs=${seedRuns}`);
    assert.match(res.report, /me\.md proposal \(not applied\): Keep replies short\./, `runs=${seedRuns}`);
    assert.equal(JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).runs, (seedRuns ?? 0) + 1);
  }
});

test('autoApply is per-group: enabled group writes while missing and false groups stay propose-only', async () => {
  const base = tmp('group-learn-per-group-');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  const specs = [
    { name: 'writer', group: { repos: [repo], bots: [], autoApply: true } },
    { name: 'default-off', group: { repos: [repo], bots: [] } },
    { name: 'explicit-off', group: { repos: [repo], bots: [], autoApply: false } },
  ];
  const guidesBefore = new Map();
  for (const s of specs) {
    const dir = join(bank, 'groups', s.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify(s.group));
    const guide = `# ${s.name}\n\n- Existing rule.\n`;
    writeFileSync(join(dir, 'guide.md'), guide);
    guidesBefore.set(s.name, guide);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n');
    seedCursor(bank, s.name, { runs: 5 });
  }
  const printed = [];
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], {
    bank,
    out: s => printed.push(s),
    reader: () => [],
    ask: async () => ({ text: 'i1 | ADD | guide | Do the smoke test first.', cost: 0.1 }),
  });
  assert.equal(code, 0);
  assert.match(readFileSync(join(bank, 'groups', 'writer', 'guide.md'), 'utf8'), /- Do the smoke test first\./);
  assert.equal(readFileSync(join(bank, 'groups', 'default-off', 'guide.md'), 'utf8'), guidesBefore.get('default-off'));
  assert.equal(readFileSync(join(bank, 'groups', 'explicit-off', 'guide.md'), 'utf8'), guidesBefore.get('explicit-off'));
  const report = printed.join('');
  assert.match(report, /# Group writer[\s\S]*?- guide\.md\n/);
  assert.match(report, /# Group default-off[\s\S]*?- guide\.md \(proposed, not applied\)/);
  assert.match(report, /# Group explicit-off[\s\S]*?- guide\.md \(proposed, not applied\)/);
});

test('invalid autoApply value warns on stderr and counts as off', async () => {
  for (const badValue of ['yes', 1, null]) {
    const { bank, repo, dir } = setup({ autoApply: badValue });
    writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
    const guideBefore = readFileSync(join(dir, 'guide.md'), 'utf8');
    const howtoBefore = readFileSync(join(dir, 'howto', 'ops.md'), 'utf8');
    seedCursor(bank, 'cds', { runs: 4 });
    const warnings = [];
    const origError = console.error;
    console.error = (...args) => { warnings.push(args.join(' ')); };
    let res;
    try {
      res = await learnGroup({
        name: 'cds', bank, nowMs: NOW, sinceMs: 0, ask: askAll,
        reader: () => [msg(repo, 'always run the smoke test')],
      });
    } finally {
      console.error = origError;
    }
    assert.equal(res.error, undefined, `autoApply=${JSON.stringify(badValue)}`);
    assert.deepEqual(res.changed, [], `autoApply=${JSON.stringify(badValue)}`);
    assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideBefore, `autoApply=${JSON.stringify(badValue)}`);
    assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), howtoBefore, `autoApply=${JSON.stringify(badValue)}`);
    assert.match(res.report, /- guide\.md \(proposed, not applied\)/, `autoApply=${JSON.stringify(badValue)}`);
    assert.ok(warnings.some(w => /invalid autoApply/i.test(w)), `expected stderr warning for autoApply=${JSON.stringify(badValue)}, got: ${warnings.join(' | ')}`);
  }
});

test('lines added during the run survive while processed lines clear, and the report carries the change', async () => {
  const { bank, dir } = setup({ autoApply: true });
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  const requests = [];
  const ask = async req => {
    requests.push(req);
    if (requests.length === 1) appendInbox('cds', 'added during the run', { bank, now: NOW });
    return {
      text: [
        'i1 | ADD | guide | When the owner says ship, run the smoke test first.',
        'i2 | ME | Keep replies short.',
      ].join('\n'),
      cost: 0.25,
    };
  };
  const res = await learnGroup({ name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0, ask, reader: () => [] });
  assert.equal(res.error, undefined);
  assert.equal(requests.length, 1);
  const inbox = readFileSync(join(dir, 'inbox.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.equal(inbox.length, 1);
  assert.equal(JSON.parse(inbox[0]).text, 'added during the run');
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal(cursor.cost, 0.25);
  assert.equal(cursor.runs, 4);
  assert.equal(res.cost, 0.25);
  assert.match(res.report, /When the owner says ship, run the smoke test first\./);
  assert.match(res.report, /owner words: "check the smoke test first"/);
  const cases = readCasesFile(join(dir, 'cases.jsonl'));
  assert.ok(cases.some(c => c.text === 'check the smoke test first'));
  assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- When the owner says ship, run the smoke test first\./);
});

test('guide changed during the run aborts with error and keeps inbox and cursor unchanged', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  const guideFile = join(dir, 'guide.md');
  const lesson = 'Run the smoke test before opening a PR.';
  const words = 'always run the smoke test before opening a PR';
  writeFileSync(guideFile, `# Guide\n\n- ${lesson}\n`);
  const inboxRaw = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), inboxRaw);
  let dropped = false;
  const ask = async req => {
    if (req.model === scanModel) return { text: `1 | ${words} | ${lesson}`, cost: 0.1 };
    if (!dropped) {
      dropped = true;
      dropLesson('cds', lesson, { bank, now: NOW });
    }
    return { text: [`1 | EDIT | guide | ${lesson} => Always run the smoke test before opening a PR.`, 'i1 | DROP'].join('\n'), cost: 0.1 };
  };
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T19:59:00.000Z', runs: 3 });
  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0, ask,
    reader: () => [msg(repo, words)],
  });
  assert.match(res.error ?? '', /file changed during the run; retry/);
  assert.ok(!readFileSync(guideFile, 'utf8').includes(lesson));
  assert.ok(!readFileSync(guideFile, 'utf8').includes('Always run the smoke test before opening a PR.'));
  const cases = readCasesFile(join(dir, 'cases.jsonl'));
  assert.equal(cases.length, 1);
  assert.equal(cases[0].status, 'dropped');
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), inboxRaw);
  const held = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(held.lastRunAt, '2026-12-23T19:59:00.000Z');
  assert.equal(held.runs, 3);
});

test('failed model call leaves inbox, guide, cases and cursor bytes unchanged', async () => {
  const casesRaw = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'old words', lesson: 'Old lesson.', count: 1, status: 'active' }) + '\n';
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n');
  writeFileSync(join(dir, 'cases.jsonl'), casesRaw);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T19:59:00.000Z', runs: 3 });
  const files = [join(dir, 'inbox.jsonl'), join(dir, 'guide.md'), join(dir, 'cases.jsonl'), join(bank, '.cache', 'group-learn', 'cds.json')];
  const before = files.map(f => readFileSync(f, 'utf8'));
  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0,
    ask: async () => { throw new Error('model down'); },
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.match(res.error ?? '', /model down/);
  assert.deepEqual(files.map(f => readFileSync(f, 'utf8')), before);
});

test('garbage scan output leaves unprocessed message for next run without advancing cursor', async () => {
  const casesRaw = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'old words', lesson: 'Old lesson.', count: 1, status: 'active' }) + '\n';
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n');
  writeFileSync(join(dir, 'cases.jsonl'), casesRaw);
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T19:59:00.000Z', runs: 3 });
  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0,
    ask: async req => (req.model === scanModel ? { text: 'looks fine', cost: 0.1 } : { text: '', cost: 0.1 }),
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(res.error, undefined);
  assert.match(res.report, /unprocessed scan line; cursor not advanced/);
  assert.match(res.report, /unprocessed inbox line kept/);
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), '# Guide\n\n- Run the smoke test before opening a PR.\n');
  assert.equal(readFileSync(join(dir, 'cases.jsonl'), 'utf8'), casesRaw);
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, '2026-12-23T19:59:00.000Z');
  assert.deepEqual(cursor.seen, []);
});

test('report write failure leaves inbox, guide, howto, cases and cursor bytes unchanged', async () => {
  const { bank, dir } = setup({ autoApply: true });
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 3 });
  const watched = [
    join(dir, 'inbox.jsonl'),
    join(dir, 'guide.md'),
    join(dir, 'howto', 'ops.md'),
    join(dir, 'cases.jsonl'),
    join(bank, '.cache', 'group-learn', 'cds.json'),
  ];
  const before = watched.map(f => readFileSync(f, 'utf8'));
  const printed = [];
  const out = s => {
    if (/Learning report|Cost:/.test(s)) throw new Error('stdout closed');
    printed.push(s);
  };
  const code = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { bank, ask: askAll, out });
  assert.equal(code, 1);
  assert.match(printed.join(''), /cds: error: stdout closed/);
  assert.ok(!printed.join('').includes('Learning report'));
  assert.ok(!printed.join('').includes('Cost:'));
  assert.deepEqual(watched.map(f => readFileSync(f, 'utf8')), before);
});

test('runLearn returns 1 when its output fails at the header, the error line or the dry report', async () => {
  const cases = [
    { failAt: /^# Group/, args: [], asked: false },
    { failAt: /Learning report|error:/, args: [], asked: true },
    { failAt: /Learning report/, args: ['--dry'], asked: true },
  ];
  for (const { failAt, args, asked } of cases) {
    const { bank, dir } = setup({ autoApply: true });
    writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
    seedCursor(bank, 'cds', { runs: 3 });
    const watched = [
      join(dir, 'inbox.jsonl'),
      join(dir, 'guide.md'),
      join(dir, 'howto', 'ops.md'),
      join(dir, 'cases.jsonl'),
      join(bank, '.cache', 'group-learn', 'cds.json'),
    ];
    const before = watched.map(f => readFileSync(f, 'utf8'));
    let calls = 0;
    const ask = async req => { calls++; return askAll(req); };
    const out = s => { if (failAt.test(s)) throw new Error('stdout closed'); };
    const code = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z', ...args], { bank, ask, out });
    assert.equal(code, 1, String(failAt));
    assert.equal(calls > 0, asked, String(failAt));
    assert.deepEqual(watched.map(f => readFileSync(f, 'utf8')), before, String(failAt));
  }
});

test('first run with no cursor and failing ask leaves no cursor file', async () => {
  const { bank, repo, dir } = setup();
  const inboxRaw = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), inboxRaw);
  const guideRaw = readFileSync(join(dir, 'guide.md'), 'utf8');
  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0,
    ask: async () => { throw new Error('model down'); },
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.match(res.error ?? '', /model down/);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), inboxRaw);
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), guideRaw);
  assert.equal(existsSync(join(bank, '.cache', 'group-learn', 'cds.json')), false);
});

/** @param {string} prefix @param {string[]} names @param {{ autoApply?: unknown }} [opts] */
function cliSetup(prefix, names, { autoApply } = {}) {
  const base = tmp(prefix);
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const stubs = join(base, 'stubs');
  for (const d of [home, bank, repo, stubs]) mkdirSync(d, { recursive: true });
  for (const name of names) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    const group = { repos: [repo], bots: [], ...(autoApply !== undefined ? { autoApply } : {}) };
    writeFileSync(join(dir, 'group.json'), JSON.stringify(group));
    writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- Run the smoke test before opening a PR.\n');
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n');
  }
  const claude = join(stubs, 'claude');
  writeFileSync(claude, [
    '#!/bin/sh',
    'cat >/dev/null',
    'case "$*" in',
    '  *"--model opus"*) printf \'%s\' \'{"result":"i1 | ADD | guide | Do the smoke test first.","total_cost_usd":0.1}\' ;;',
    '  *) printf \'%s\' \'{"result":"1 | always run the smoke test | Do the smoke test first.","total_cost_usd":0.1}\' ;;',
    'esac',
  ].join('\n'));
  chmodSync(claude, 0o755);
  return { base, home, bank, repo, stubs };
}

function cliEnv(home, bank, stubs) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('BANK_') || k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k === 'XDG_DATA_HOME' || k === 'NODE_TEST_CONTEXT') continue;
    if (typeof v === 'string') env[k] = v;
  }
  env.HOME = home;
  env.MEMORY_BANK = bank;
  env.PATH = `${stubs}:${env.PATH || ''}`;
  return env;
}

const claudeModelEnv = {
  BANK_GROUP_LEARN_SCAN_MODEL: 'claude:sonnet',
  BANK_GROUP_LEARN_SORT_MODEL: 'claude:opus',
};

test('CLI without --group learns all groups with the stub claude model', async t => {
  const { home, bank, repo, stubs } = cliSetup('group-learn-cli-all-', ['cds', 'ops'], { autoApply: true });
  seedCursor(bank, 'cds', { runs: 3 });
  seedCursor(bank, 'ops', { runs: 3 });
  const env = { ...cliEnv(home, bank, stubs), ...claudeModelEnv };
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env, cwd: repo, t }).done;
  assert.equal(res.code, 0, res.err + res.out);
  assert.match(res.out, /# Group cds/);
  assert.match(res.out, /# Group ops/);
  assert.match(res.out, /Cost: \$0\.1000/);
  for (const name of ['cds', 'ops']) {
    assert.match(readFileSync(join(bank, 'groups', name, 'guide.md'), 'utf8'), /- Do the smoke test first\./);
  }
});

test('CLI --group with an unknown name exits 2', async t => {
  const { home, bank, repo, stubs } = cliSetup('group-learn-cli-unknown-', ['cds']);
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'nope', '--now', new Date(NOW).toISOString()], { env: cliEnv(home, bank, stubs), cwd: repo, t }).done;
  assert.equal(res.code, 2);
  assert.match(res.err, /unknown group nope/);
});

test('CLI --dry writes nothing', async t => {
  const { home, bank, repo, stubs } = cliSetup('group-learn-cli-dry-', ['cds']);
  const before = snapshotTree(bank);
  const env = { ...cliEnv(home, bank, stubs), ...claudeModelEnv };
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--dry', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env, cwd: repo, t }).done;
  assert.equal(res.code, 0, res.err + res.out);
  assert.match(res.out, /\+ - Do the smoke test first\./);
  assert.match(res.out, /owner words: "check the smoke test first"/);
  assert.deepEqual(snapshotTree(bank), before);
  assert.equal(existsSync(join(bank, '.cache')), false);
});

test('CLI whose stdout pipe closes during the model call exits non-zero and changes no bank file', async t => {
  const { base, home, bank, repo, stubs } = cliSetup('group-learn-cli-epipe-', ['cds']);
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- Check the queue before a deploy.\n');
  writeFileSync(join(bank, 'me.md'), '# How I work (me.md)\n\n- Keep replies short.\n');
  seedCursor(bank, 'cds', { runs: 3 });
  const go = join(base, 'go');
  const asked = join(base, 'asked');
  writeFileSync(join(stubs, 'claude'), [
    `#!${process.execPath}`,
    "const { existsSync, readFileSync, writeFileSync } = require('node:fs');",
    "readFileSync(0);",
    `writeFileSync(${JSON.stringify(asked)}, '');`,
    'const tick = new Int32Array(new SharedArrayBuffer(4));',
    `while (!existsSync(${JSON.stringify(go)})) Atomics.wait(tick, 0, 0, 10);`,
    "process.stdout.write(JSON.stringify({ result: 'i1 | ADD | guide | Do the smoke test first.', total_cost_usd: 0.1 }));",
  ].join('\n'));
  const watched = [
    join(dir, 'guide.md'),
    join(dir, 'howto', 'ops.md'),
    join(dir, 'inbox.jsonl'),
    join(dir, 'cases.jsonl'),
    join(bank, 'me.md'),
    join(bank, '.cache', 'group-learn', 'cds.json'),
  ];
  const before = watched.map(f => readFileSync(f, 'utf8'));
  const env = { ...cliEnv(home, bank, stubs), ...claudeModelEnv };
  const child = spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString()], { env, cwd: repo, t });
  const header = new Promise(res => child.stdout.on('data', () => { if (child.out().includes('# Group cds\n')) res(true); }));
  assert.equal(await Promise.race([header, child.done.then(() => false)]), true, child.err());
  const closed = new Promise(res => child.stdout.once('close', res));
  child.stdout.destroy();
  await closed;
  writeFileSync(go, '');
  const res = await child.done;
  assert.ok(existsSync(asked), res.err);
  assert.deepEqual(watched.map(f => readFileSync(f, 'utf8')), before);
  assert.equal(res.code, 1, res.err);
  assert.match(res.err, /EPIPE/);
});

test('--since later than cursor does not advance lastRunAt; plain run still reads missed message', async () => {
  const { bank, repo } = setup();
  const twoDaysAgo = NOW - 48 * 3600000;
  const twentyFiveHoursAgo = NOW - 25 * 3600000;
  const oneHourAgo = NOW - 3600000;
  seedCursor(bank, 'cds', { lastRunAt: new Date(twoDaysAgo).toISOString(), runs: 3 });
  const reader = ({ sinceMs }) => {
    if (twentyFiveHoursAgo >= sinceMs) return [{ ...msg(repo, 'missed lesson'), ms: twentyFiveHoursAgo }];
    return [];
  };
  const r1 = await learnGroup({ name: 'cds', bank, nowMs: NOW, sinceMs: oneHourAgo, ask: async () => ({ text: 'NONE', cost: 0 }), reader });
  assert.equal(r1.error, undefined);
  const c1 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c1.lastRunAt, new Date(twoDaysAgo).toISOString());

  const seenMsgs = [];
  const r2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000,
    ask: async req => { seenMsgs.push(req.input); return { text: 'NONE', cost: 0 }; },
    reader,
  });
  assert.equal(r2.error, undefined);
  assert.ok(seenMsgs.some(s => s.includes('missed lesson')));
  const c2 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c2.lastRunAt, new Date(NOW + 1000).toISOString());
});

test('--since at or before cursor advances lastRunAt to now', async () => {
  const { bank, repo } = setup();
  const twoDaysAgo = NOW - 48 * 3600000;
  const threeDaysAgo = NOW - 72 * 3600000;
  seedCursor(bank, 'cds', { lastRunAt: new Date(twoDaysAgo).toISOString(), runs: 3 });
  const r = await learnGroup({
    name: 'cds', bank, nowMs: NOW, sinceMs: threeDaysAgo,
    ask: async () => ({ text: 'NONE', cost: 0 }),
    reader: () => [{ ...msg(repo, 'check'), ms: twoDaysAgo + 1000 }],
  });
  assert.equal(r.error, undefined);
  const c = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c.lastRunAt, new Date(NOW).toISOString());
});

test('broken transcript over three runs never brings back old messages on claude, opencode and agy', async () => {
  const T1 = NOW;
  const T2 = NOW + 60_000;
  const T3 = NOW + 120_000;
  const oldMs = NOW - 48 * 3600000;
  const windowStart = NOW - 3600000;
  const msg1Ms = NOW - 10_000;
  const truncMs = NOW - 5_000;
  const newMs = T2 - 1_000;

  for (const cli of ['claude', 'opencode', 'agy']) {
    const { base, bank, repo } = setup();
    seedCursor(bank, 'cds', { lastRunAt: new Date(windowStart).toISOString(), runs: 3 });
    const claudeDir = join(base, 'projects', 'p');
    const opencodeDb = join(base, 'opencode.db');
    const agyDir = join(base, 'agy');
    let readerOpts = { claudeRoots: [], opencodeDb: join(base, 'none.db'), agyDirPath: join(base, 'none-agy') };
    let expectedSid = '';

    const writeState = phase => {
      if (cli === 'claude') {
        mkdirSync(claudeDir, { recursive: true });
        const file = join(claudeDir, 's.jsonl');
        expectedSid = file;
        const lines = [
          JSON.stringify({ type: 'user', timestamp: new Date(oldMs).toISOString(), cwd: repo, message: { content: 'old message' } }),
          JSON.stringify({ type: 'user', timestamp: new Date(msg1Ms).toISOString(), cwd: repo, message: { content: 'first message' } }),
        ];
        if (phase === 1) lines.push('{"type":"user","timestamp":"' + new Date(truncMs).toISOString());
        else lines.push(JSON.stringify({ type: 'user', timestamp: new Date(truncMs).toISOString(), cwd: repo, message: { content: 'completed line' } }));
        if (phase >= 2) lines.push(JSON.stringify({ type: 'user', timestamp: new Date(newMs).toISOString(), cwd: repo, message: { content: 'later message' } }));
        writeFileSync(file, lines.join('\n') + '\n');
        readerOpts = { claudeRoots: [join(base, 'projects')], opencodeDb: join(base, 'none.db'), agyDirPath: join(base, 'none-agy') };
      } else if (cli === 'opencode') {
        expectedSid = 'ses_1';
        const db = new DatabaseSync(opencodeDb);
        db.exec('create table if not exists session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
        db.exec('create table if not exists session_message (id text primary key, session_id text, type text, time_created integer, data text)');
        db.exec('delete from session_v2; delete from session_message;');
        db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_1', repo, null, msg1Ms);
        db.prepare('insert into session_message values (?,?,?,?,?)').run('m0', 'ses_1', 'user', oldMs, JSON.stringify({ text: 'old message' }));
        db.prepare('insert into session_message values (?,?,?,?,?)').run('m1', 'ses_1', 'user', msg1Ms, JSON.stringify({ text: 'first message' }));
        if (phase === 1) db.prepare('insert into session_message values (?,?,?,?,?)').run('m2', 'ses_1', 'user', truncMs, '{"text":"cut');
        else db.prepare('insert into session_message values (?,?,?,?,?)').run('m2', 'ses_1', 'user', truncMs, JSON.stringify({ text: 'completed line' }));
        if (phase >= 2) db.prepare('insert into session_message values (?,?,?,?,?)').run('m3', 'ses_1', 'user', newMs, JSON.stringify({ text: 'later message' }));
        db.close();
        readerOpts = { claudeRoots: [], opencodeDb, agyDirPath: join(base, 'none-agy') };
      } else {
        expectedSid = 'c1';
        mkdirSync(agyDir, { recursive: true });
        const db = new DatabaseSync(join(agyDir, 'conversation_summaries.db'));
        db.exec('create table if not exists conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
        db.exec('delete from conversation_summaries;');
        db.prepare('insert into conversation_summaries values (?,?,?)').run('c1', JSON.stringify([repo]), '');
        db.close();
        const logs = join(agyDir, 'brain', 'c1', '.system_generated', 'logs');
        mkdirSync(logs, { recursive: true });
        const lines = [
          JSON.stringify({ type: 'USER_INPUT', created_at: new Date(oldMs).toISOString(), content: '<USER_REQUEST>old message</USER_REQUEST>' }),
          JSON.stringify({ type: 'USER_INPUT', created_at: new Date(msg1Ms).toISOString(), content: '<USER_REQUEST>first message</USER_REQUEST>' }),
        ];
        if (phase === 1) lines.push('{"type":"USER_INPUT","content":"<USER_REQUEST>cut');
        else lines.push(JSON.stringify({ type: 'USER_INPUT', created_at: new Date(truncMs).toISOString(), content: '<USER_REQUEST>completed line</USER_REQUEST>' }));
        if (phase >= 2) lines.push(JSON.stringify({ type: 'USER_INPUT', created_at: new Date(newMs).toISOString(), content: '<USER_REQUEST>later message</USER_REQUEST>' }));
        writeFileSync(join(logs, 'transcript.jsonl'), lines.join('\n') + '\n');
        readerOpts = { claudeRoots: [], opencodeDb: join(base, 'none.db'), agyDirPath: agyDir };
      }
    };

    const runPhase = async (phase, now) => {
      writeState(phase);
      const seenTexts = [];
      const res = await learnGroup({
        name: 'cds', bank, nowMs: now,
        ask: async req => { seenTexts.push(req.input); return { text: 'NONE', cost: 0 }; },
        reader: opts => readOwnerMessages({ ...opts, ...readerOpts }),
      });
      assert.equal(res.error, undefined, `${cli} phase ${phase}`);
      return { res, seen: seenTexts.join('\n') };
    };

    const r1 = await runPhase(1, T1);
    assert.ok(!r1.seen.includes('old message'), `${cli} r1 old`);
    assert.ok(r1.seen.includes('first message'), `${cli} r1 first`);
    assert.equal(r1.res.issues.length, 1, `${cli} r1 issue`);
    assert.equal(r1.res.issues[0].sid, expectedSid, `${cli} r1 sid`);
    const issueLines = r1.res.report.split('\n').filter(l => l.startsWith(`- ${cli} ${expectedSid} `) || l.startsWith(`- ${cli} ${expectedSid}:`));
    assert.equal(issueLines.length, 1, `${cli} r1 report once`);

    const r2 = await runPhase(2, T2);
    assert.ok(!r2.seen.includes('old message'), `${cli} r2 old`);
    assert.ok(!r2.seen.includes('first message'), `${cli} r2 first deduped`);
    assert.ok(r2.seen.includes('completed line'), `${cli} r2 completed`);
    assert.ok(r2.seen.includes('later message'), `${cli} r2 later`);
    assert.equal(r2.res.issues.length, 0, `${cli} r2 resolved`);

    const r3 = await runPhase(3, T3);
    assert.ok(!r3.seen.includes('old message'), `${cli} r3 old`);
    assert.ok(!r3.seen.includes('first message'), `${cli} r3 first`);
    assert.ok(!r3.seen.includes('completed line'), `${cli} r3 completed`);
    assert.ok(!r3.seen.includes('later message'), `${cli} r3 later`);
  }
});

test('half-processed run records processed message in seen and does not repeat it on the next run', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  seedCursor(bank, 'cds', { runs: 3 });
  const m1 = { n: 1, ms: NOW - 2000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo, before: '', msg: 'first rule' };
  const m2 = { n: 2, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo, before: '', msg: 'second rule' };
  const r1 = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [m1, m2],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | first rule | Lesson one.\n2 | second rule | Lesson two.', cost: 0.1 };
      return { text: '1 | ADD | guide | Lesson one.\n2 | ADD | invalid:target | Lesson two.', cost: 0.1 };
    },
  });
  assert.equal(r1.error, undefined);
  assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- Lesson one\./);

  const scanInputs = [];
  const r2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000,
    reader: () => [m1, m2],
    ask: async req => {
      if (req.model === scanModel) {
        scanInputs.push(req.input);
        return { text: '2 | second rule | Lesson two.', cost: 0.1 };
      }
      return { text: '2 | ADD | guide | Lesson two.', cost: 0.1 };
    },
  });
  assert.equal(r2.error, undefined);
  assert.ok(!scanInputs.join('\n').includes('first rule'));
  assert.ok(scanInputs.join('\n').includes('second rule'));
  const guide = readFileSync(join(dir, 'guide.md'), 'utf8');
  assert.equal((guide.match(/Lesson one/g) || []).length, 1);
  assert.match(guide, /- Lesson two\./);
});

test('malformed inbox line stays with warning and does not hold cursor', async () => {
  const { bank, repo, dir } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  writeFileSync(join(dir, 'inbox.jsonl'), '{not json\n');
  const r1 = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [{ ...msg(repo, 'check once'), ms: NOW - 1000 }],
    ask: async () => ({ text: 'NONE', cost: 0 }),
  });
  assert.equal(r1.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '{not json\n');
  assert.match(r1.report, /malformed inbox line kept/);
  const c1 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c1.lastRunAt, new Date(NOW).toISOString());

  // Empty run with malformed inbox line also advances cursor
  const r2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000,
    reader: () => [],
    ask: async () => ({ text: 'NONE', cost: 0 }),
  });
  assert.equal(r2.error, undefined);
  assert.match(r2.report, /malformed inbox line kept/);
  const c2 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c2.lastRunAt, new Date(NOW + 1000).toISOString());
});

const replyEntryOf = (lines, ownerWords, { change = false } = {}) => {
  const i = lines.findIndex(l => l.includes(`owner words: "${ownerWords}"`));
  assert.ok(i >= 0, `no entry for ${ownerWords}`);
  return lines[change ? i - 1 : i + 1];
};

const reportOfReplies = async ({ messages, inbox = '', sortText }) => {
  const env = setup();
  writeFileSync(join(env.dir, 'inbox.jsonl'), inbox);
  const ask = async req => req.model === scanModel
    ? { text: messages.map(m => `${m.n} | ${m.msg} | lesson ${m.n}`).join('\n'), cost: 0 }
    : { text: sortText, cost: 0 };
  const res = await learnGroup({ name: 'cds', bank: env.bank, nowMs: NOW, sinceMs: 0, ask, reader: () => messages });
  assert.equal(res.error, undefined);
  return res.report.split('\n');
};

test('each report entry carries the agent reply of its own message', async () => {
  const w = n => `words ${n}`;
  const messages = [1, 2, 3, 4, 5, 6].map(n => ({ ...msg(setup().repo, w(n)), n, before: `reply ${n}` }));
  const inbox = [
    JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'inbox unsure words' }),
    JSON.stringify({ at: '2026-12-23T19:10:00.000Z', text: 'inbox kept words' }),
    'not json at all',
  ].join('\n') + '\n';
  const lines = await reportOfReplies({
    messages, inbox,
    sortText: [
      `1 | ADD | guide | Line one.`,
      `2 | ME | Me line.`,
      `3 | FACT | Fact text.`,
      `4 | UNSURE | open question`,
      `5 | DELETE | guide | missing line`,
      `i1 | UNSURE | inbox question`,
    ].join('\n'),
  });
  assert.equal(replyEntryOf(lines, w(1), { change: true }), '    agent reply: "reply 1"');
  assert.equal(replyEntryOf(lines, w(2)), '  - agent reply: "reply 2"');
  assert.equal(replyEntryOf(lines, w(3)), '  - agent reply: "reply 3"');
  assert.equal(replyEntryOf(lines, w(4)), '  - agent reply: "reply 4"');
  assert.equal(replyEntryOf(lines, w(5)), '  - agent reply: "reply 5"');
  assert.equal(replyEntryOf(lines, w(6)), '  - agent reply: "reply 6"');
  assert.equal(replyEntryOf(lines, 'inbox unsure words'), '  - agent reply: none');
  assert.equal(replyEntryOf(lines, 'inbox kept words'), '  - agent reply: none');
  assert.equal(replyEntryOf(lines, 'not json at all'), '  - agent reply: none');
});

test('a skipped dropped line carries its own agent reply', async () => {
  const env = setup();
  dropLesson('cds', 'Never do the thing.', { bank: env.bank, now: NOW });
  const messages = [{ ...msg(env.repo, 'do the thing'), before: 'dropped reply' }];
  const ask = async req => req.model === scanModel
    ? { text: '1 | do the thing | Do the thing.', cost: 0 }
    : { text: '1 | ADD | guide | Never do the thing.', cost: 0 };
  const res = await learnGroup({ name: 'cds', bank: env.bank, nowMs: NOW, sinceMs: 0, ask, reader: () => messages });
  const lines = res.report.split('\n');
  assert.ok(lines.some(l => l.includes('skipped dropped line')));
  assert.equal(replyEntryOf(lines, 'do the thing'), '  - agent reply: "dropped reply"');
});

test('a long agent reply keeps its last 600 characters', async () => {
  const before = `${'A'.repeat(50)}${'B'.repeat(600)}`;
  const lines = await reportOfReplies({
    messages: [{ ...msg(setup().repo, 'long words'), before }],
    sortText: '1 | FACT | Fact text.',
  });
  assert.equal(replyEntryOf(lines, 'long words'), `  - agent reply: "${'B'.repeat(600)}"`);
});

test('a multi-line agent reply stays on one line', async () => {
  const lines = await reportOfReplies({
    messages: [{ ...msg(setup().repo, 'tall words'), before: 'first line\n\n  second line\nthird' }],
    sortText: '1 | FACT | Fact text.',
  });
  assert.equal(replyEntryOf(lines, 'tall words'), '  - agent reply: "first line second line third"');
});

test('an empty agent reply reads none', async () => {
  const lines = await reportOfReplies({
    messages: [{ ...msg(setup().repo, 'quiet words'), before: '  ' }],
    sortText: '1 | FACT | Fact text.',
  });
  assert.equal(replyEntryOf(lines, 'quiet words'), '  - agent reply: none');
});

test('a shared-bot handoff nobody accepted carries the agent reply', async () => {
  const base = tmp('group-learn-handoff-reply-');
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
    seedCursor(bank, name, { runs: 3 });
  }
  const msgs = [{ n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: 'handoff reply', msg: 'handoff words' }];
  const printed = [];
  let scanCalls = 0;
  await runLearn(['--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
    bank,
    out: s => printed.push(s),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        scanCalls += 1;
        return scanCalls === 1 ? { text: '1 | handoff words | Beta rule.', cost: 0 } : { text: 'NONE', cost: 0 };
      }
      return { text: '1 | OTHER_GROUP | beta | belongs to beta', cost: 0 };
    },
  });
  const lines = printed.join('').split('\n');
  assert.equal(replyEntryOf(lines, 'handoff words'), '  - agent reply: "handoff reply"');
});

test('CLI with claude model config sends stub claude exact flags and input', async t => {
  const { base, home, bank, repo, stubs } = cliSetup('group-learn-claude-args-', ['cds']);
  const log = join(base, 'claude-calls.jsonl');
  writeFileSync(join(stubs, 'claude'), [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const stdin = fs.readFileSync(0, 'utf8');",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');`,
    "process.stdout.write(JSON.stringify({ result: 'i1 | ADD | guide | Do the smoke test first.', total_cost_usd: 0.12 }));",
  ].join('\n'));
  chmodSync(join(stubs, 'claude'), 0o755);
  const env = { ...cliEnv(home, bank, stubs), ...claudeModelEnv };
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env, cwd: repo, t }).done;
  assert.equal(res.code, 0, res.err + res.out);
  assert.match(res.out, /Cost: \$0\.1200/);
  assert.doesNotMatch(res.out, /Tokens:/);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].argv.slice(0, 12), [
    '-p', '--model', 'opus', '--setting-sources', '', '--tools', '',
    '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json', '--system-prompt',
  ]);
  assert.equal(calls[0].argv.length, 13);
  assert.match(calls[0].stdin, /# inbox lines/);
  assert.match(calls[0].stdin, /check the smoke test first/);
});

test('CLI supports agy-only, mixed claude+agy, env overrides, and existing cursor without tokens', async t => {
  const { base, home, bank, repo, stubs } = cliSetup('group-learn-cli-agy-', ['cds'], { autoApply: true });
  seedCursor(bank, 'cds', { runs: 3, cost: 0.2 });
  const claudeLog = join(base, 'claude.jsonl');
  const agyLog = join(base, 'agy.jsonl');
  writeFileSync(join(stubs, 'claude'), [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const stdin = fs.readFileSync(0, 'utf8');",
    `fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');`,
    "process.stdout.write(JSON.stringify({ result: '1 | always run the smoke test | Do the smoke test first.', total_cost_usd: 0.05 }));",
  ].join('\n'));
  chmodSync(join(stubs, 'claude'), 0o755);
  writeFileSync(join(stubs, 'agy'), [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const stdin = fs.readFileSync(0, 'utf8');",
    `fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');`,
    "process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'i1 | ADD | guide | Do the smoke test first.', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 10, total_tokens: 135 } } }) + '\\n');",
  ].join('\n'));
  chmodSync(join(stubs, 'agy'), 0o755);

  const envAgyOnly = {
    ...cliEnv(home, bank, stubs),
    BANK_GROUP_LEARN_SCAN_MODEL: 'agy:gemini-helium-low',
    BANK_GROUP_LEARN_SORT_MODEL: 'agy:gemini-helium-medium',
  };
  const r1 = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env: envAgyOnly, cwd: repo, t }).done;
  assert.equal(r1.code, 0, r1.err + r1.out);
  assert.doesNotMatch(r1.out, /Cost:/);
  assert.match(r1.out, /Tokens: 100 in, 20 out, 5 thinking, 10 cache read, 135 total/);
  assert.equal(existsSync(claudeLog), false);
  const savedCursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.deepEqual(savedCursor.tokens, { input: 100, output: 20, thinking: 5, cacheRead: 10, total: 135 });

  const agyDir = join(base, 'agy-home');
  mkdirSync(agyDir, { recursive: true });
  const db = new DatabaseSync(join(agyDir, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('tmp_conv', JSON.stringify([join(base, 'outside-temp-dir')]), '');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('repo_conv', JSON.stringify([repo]), '');
  db.close();
  for (const [cid, text] of [['tmp_conv', 'temp prompt leak'], ['repo_conv', 'real owner msg']]) {
    const logs = join(agyDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', created_at: new Date(NOW - 1000).toISOString(), content: `<USER_REQUEST>${text}</USER_REQUEST>` }) + '\n');
  }
  const isolated = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: NOW - 60_000,
    untilMs: NOW + 1,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agyDir,
  });
  assert.equal(isolated.length, 1);
  assert.equal(isolated[0].msg, 'real owner msg');

  const mixedMsgs = [];
  const savedScan = process.env.BANK_GROUP_LEARN_SCAN_MODEL;
  const savedSort = process.env.BANK_GROUP_LEARN_SORT_MODEL;
  process.env.BANK_GROUP_LEARN_SCAN_MODEL = 'claude:sonnet';
  process.env.BANK_GROUP_LEARN_SORT_MODEL = 'agy:gemini-helium-medium';
  let mixedRes;
  try {
    mixedRes = await runLearn(['--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], {
      bank,
      out: s => mixedMsgs.push(s),
      reader: () => [msg(repo, 'always run the smoke test')],
      ask: async req => req.model === 'sonnet'
        ? { text: '1 | always run the smoke test | Rule.', cost: 0.03 }
        : { text: '1 | DROP', cost: 0, tokens: { input: 50, output: 5, thinking: 1, cacheRead: 2, total: 58 } },
    });
  } finally {
    if (savedScan === undefined) delete process.env.BANK_GROUP_LEARN_SCAN_MODEL;
    else process.env.BANK_GROUP_LEARN_SCAN_MODEL = savedScan;
    if (savedSort === undefined) delete process.env.BANK_GROUP_LEARN_SORT_MODEL;
    else process.env.BANK_GROUP_LEARN_SORT_MODEL = savedSort;
  }
  assert.equal(mixedRes, 0);
  const mixedOut = mixedMsgs.join('');
  assert.match(mixedOut, /Cost: \$0\.0300/);
  assert.match(mixedOut, /Tokens: 50 in, 5 out, 1 thinking, 2 cache read, 58 total/);
});

test('CLI stub agy failures exit 1 without changing bank files or falling back to claude', async t => {
  const cases = [
    { name: 'non-zero exit', script: 'process.stderr.write("boom"); process.exit(2);' },
    { name: 'timeout', script: 'setTimeout(() => {}, 5000);', timeoutMs: '200' },
    { name: 'non-JSON stdout', script: 'process.stdout.write("not json\\n");' },
    { name: 'missing result event', script: 'process.stdout.write(JSON.stringify({ event: "progress" }) + "\\n");' },
    { name: 'ERROR status with exit 0', script: 'process.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "bad model" } }) + "\\n");', match: /bad model/ },
  ];
  for (const tc of cases) {
    const { base, home, bank, repo, stubs } = cliSetup('group-learn-agy-fail-', ['cds'], { autoApply: true });
    const claudeMarker = join(base, 'claude-called');
    writeFileSync(join(stubs, 'claude'), `#!/bin/sh\ntouch ${JSON.stringify(claudeMarker)}\nexit 99\n`);
    chmodSync(join(stubs, 'claude'), 0o755);
    writeFileSync(join(stubs, 'agy'), `#!${process.execPath}\nconst fs=require('node:fs');fs.readFileSync(0);\n${tc.script}\n`);
    chmodSync(join(stubs, 'agy'), 0o755);
    const before = snapshotTree(bank);
    const env = {
      ...cliEnv(home, bank, stubs),
      BANK_GROUP_LEARN_SCAN_MODEL: 'claude:sonnet',
      BANK_GROUP_LEARN_SORT_MODEL: 'agy:gemini-helium-medium',
      ...(tc.timeoutMs ? { BANK_GROUP_LEARN_TIMEOUT_MS: tc.timeoutMs } : {}),
    };
    const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env, cwd: repo, t }).done;
    assert.equal(res.code, 1, `${tc.name}: ${res.err} ${res.out}`);
    assert.match(res.err + res.out, /agy/i, tc.name);
    if (tc.match) assert.match(res.err + res.out, tc.match, tc.name);
    assert.equal(existsSync(claudeMarker), false, `${tc.name}: must not fall back to claude`);
    assert.deepEqual(snapshotTree(bank), before, `${tc.name}: bank files must not change`);
  }
});

test('learn writes proposals to groups/learn/<day>.jsonl and --dry writes none', async () => {
  const { bank, repo, dir } = setup();
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 3 });
  const day = today(new Date(NOW));

  const dryRes = await learnGroup({
    name: 'cds', bank, dry: true, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(dryRes.error, undefined);
  assert.equal(existsSync(proposalDayPath(day, bank)), false);

  const realRes = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(realRes.error, undefined);
  const proposals = readDayProposals(day, { bank });
  assert.equal(proposals.length, 3);
  assert.deepEqual(proposals.map(p => p.targets[0].target), ['groups/cds/guide.md', 'groups/cds/howto/ops.md', 'me.md']);
  assert.ok(proposals.every(p => p.op === 'add' && p.decision.status === 'waiting'));
  assert.equal(proposals[0].targets[0].ownerWords, 'always run the smoke test');

  assert.deepEqual(readGroups(bank).map(g => g.name), ['cds']);
  const origBank = process.env.MEMORY_BANK;
  process.env.MEMORY_BANK = bank;
  try {
    const check = checkData();
    assert.ok(!check.bad.some(e => e.includes('groups/learn')), check.bad.join('\n'));
  } finally {
    process.env.MEMORY_BANK = origBank;
  }
});

test('runLearn orders proposals by group with me.md last in one sequence', async () => {
  const base = tmp('group-learn-order-');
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
    writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: `${name} me words` }) + '\n');
    seedCursor(bank, name, { runs: 3 });
  }
  writeFileSync(join(bank, 'me.md'), '# Me\n');

  const askFor = name => async req => {
    if (req.model === scanModel) return { text: `1 | ${name} words | ${name} rule`, cost: 0.1 };
    return {
      text: [
        `i1 | ME | ${name} me rule.`,
        `1 | ADD | guide | ${name} guide rule.`,
      ].join('\n'),
      cost: 0.1,
    };
  };
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', '0'], {
    bank,
    out: () => {},
    ask: async req => {
      if (req.input.includes('alpha')) return askFor('alpha')(req);
      return askFor('beta')(req);
    },
    reader: ({ inGroup }) => {
      if (inGroup(repoA)) return [msg(repoA, 'alpha words')];
      if (inGroup(repoB)) return [msg(repoB, 'beta words')];
      return [];
    },
  });
  assert.equal(code, 0);
  const proposals = readDayProposals(today(new Date(NOW)), { bank });
  assert.deepEqual(
    proposals.map(p => [p.number, p.targets[0].group, p.targets[0].target]),
    [
      [1, 'alpha', 'groups/alpha/guide.md'],
      [2, 'beta', 'groups/beta/guide.md'],
      [3, 'alpha', 'me.md'],
      [4, 'beta', 'me.md'],
    ],
  );
});

test('autoApply true stores guide/howto proposals as accepted and me.md as waiting', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  writeFileSync(join(dir, 'inbox.jsonl'), twoLineInbox());
  seedCursor(bank, 'cds', { runs: 3 });
  const day = today(new Date(NOW));

  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(repo, 'always run the smoke test')],
  });
  assert.equal(res.error, undefined);
  const proposals = readDayProposals(day, { bank });
  assert.deepEqual(
    proposals.map(p => [p.targets[0].target, p.decision.status]),
    [
      ['groups/cds/guide.md', 'accepted'],
      ['groups/cds/howto/ops.md', 'accepted'],
      ['me.md', 'waiting'],
    ],
  );
});

test('agentReply in proposals is clipped to one line and last report_reply_max_chars chars matching report', async () => {
  const { bank, repo } = setup();
  seedCursor(bank, 'cds', { runs: 3 });
  const maxChars = cfg('group_memory.report_reply_max_chars');
  const longReply = 'line one\n' + 'x'.repeat(maxChars + 50) + 'TAIL_END';
  const res = await learnGroup({
    name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0,
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | always run smoke | Run smoke.', cost: 0.1 };
      return { text: '1 | ADD | guide | Run smoke.', cost: 0.1 };
    },
    reader: () => [{ ...msg(repo, 'always run smoke'), before: longReply }],
  });
  assert.equal(res.error, undefined);
  const proposals = readDayProposals(today(new Date(NOW)), { bank });
  const storedReply = proposals[0].targets[0].agentReply;
  assert.equal(storedReply.includes('\n'), false);
  assert.equal(storedReply.length, maxChars);
  assert.ok(storedReply.endsWith('TAIL_END'));
  assert.ok(res.report.includes(`agent reply: ${JSON.stringify(storedReply)}`));
});

test('message still invalid after final scan attempt is reported unprocessed and stays for next run while rest finishes', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  const m1 = { n: 1, ms: NOW - 2000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo, before: 'reply 1', msg: 'valid rule' };
  const m2 = { n: 2, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo, before: 'reply 2', msg: 'bad rule' };
  const r1 = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [m1, m2],
    ask: async req => {
      if (req.model === scanModel) {
        if (req.input.includes('"n":1')) return { text: '1 | valid rule | Valid lesson.\n2 | bad rule | ', cost: 0.1 };
        return { text: '2 | bad rule | ', cost: 0.1 };
      }
      return { text: '1 | ADD | guide | Valid lesson.', cost: 0.1 };
    },
  });
  assert.equal(r1.error, undefined);
  assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- Valid lesson\./);
  assert.match(r1.report, /unprocessed scan line; cursor not advanced/);
  assert.match(r1.report, /owner words: "bad rule"/);
  const c1 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c1.lastRunAt, '2026-12-23T00:00:00.000Z');
  assert.equal(c1.seen.length, 1);

  const scanInputs = [];
  const r2 = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000,
    reader: () => [m1, m2],
    ask: async req => {
      if (req.model === scanModel) {
        scanInputs.push(req.input);
        return { text: '2 | bad rule | Fixed lesson.', cost: 0.1 };
      }
      return { text: '2 | ADD | guide | Fixed lesson.', cost: 0.1 };
    },
  });
  assert.equal(r2.error, undefined);
  assert.ok(!scanInputs.join('\n').includes('valid rule'));
  assert.ok(scanInputs.join('\n').includes('bad rule'));
  assert.match(readFileSync(join(dir, 'guide.md'), 'utf8'), /- Fixed lesson\./);
  const c2 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(c2.lastRunAt, new Date(NOW + 1000).toISOString());
  assert.equal(c2.seen.length, 2);
});

test('mirrored event across two groups sharing a bot is scanned once and routed to both groups', async () => {
  const bank = tmp('learn-shared-e4-');
  const repoA = mkrepo('shared-a');
  const repoB = mkrepo('shared-b');
  const bot = tmp('shared-bot-');
  put(bank, 'groups/alpha/group.json', JSON.stringify({ repos: [repoA], bots: [bot], autoApply: true }));
  put(bank, 'groups/beta/group.json', JSON.stringify({ repos: [repoB], bots: [bot], autoApply: true }));
  seedCursor(bank, 'alpha', { runs: 1 });
  seedCursor(bank, 'beta', { runs: 1 });

  const sharedMsg = {
    n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot,
    before: 'reply shared', msg: 'shared rule across groups',
    sid: 'shared-ses', session: 'shared-ses', sourceEventId: 'e4',
    sourceId: 'claude:shared-ses:e4', provenance: 'owner', provenanceReason: 'human_origin',
    at: new Date(NOW - 1000).toISOString(),
  };

  let scanCalls = 0;
  const sortGroups = [];
  const code = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank,
    out: () => {},
    reader: ({ inGroup }) => (inGroup(bot) ? [sharedMsg] : []),
    ask: async req => {
      if (req.model === scanModel) {
        scanCalls++;
        return { text: '1 | shared rule across groups | Shared lesson.', cost: 0.1 };
      }
      if (req.system.includes('other group(s): beta')) sortGroups.push('alpha');
      if (req.system.includes('other group(s): alpha')) sortGroups.push('beta');
      return { text: '1 | ADD | guide | Shared lesson.', cost: 0.1 };
    },
  });
  assert.equal(code, 0);
  assert.equal(scanCalls, 1);
  assert.match(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), /- Shared lesson\./);
  assert.match(readFileSync(join(bank, 'groups/beta/guide.md'), 'utf8'), /- Shared lesson\./);
  assert.deepEqual(sortGroups.sort(), ['alpha', 'beta']);

  const state = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(state.events['claude:shared-ses:e4'].groups.alpha.state, 'applied');
  assert.equal(state.events['claude:shared-ses:e4'].groups.beta.state, 'applied');
});

test('partial group failure keeps successful group committed and retries failed group without clearing unrelated inbox', async () => {
  const bank = tmp('learn-partial-fail-');
  const repoA = mkrepo('pf-a');
  const repoB = mkrepo('pf-b');
  put(bank, 'groups/alpha/group.json', JSON.stringify({ repos: [repoA], bots: [], autoApply: true }));
  put(bank, 'groups/beta/group.json', JSON.stringify({ repos: [repoB], bots: [], autoApply: true }));
  const alphaInbox = JSON.stringify({ at: new Date(NOW - 2000).toISOString(), text: 'alpha pref' });
  const betaInbox = JSON.stringify({ at: new Date(NOW - 2000).toISOString(), text: 'beta pref' });
  const unrelatedInbox = JSON.stringify({ at: new Date(NOW - 1000).toISOString(), text: 'unrelated beta pref' });
  put(bank, 'groups/alpha/inbox.jsonl', alphaInbox + '\n');
  put(bank, 'groups/beta/inbox.jsonl', betaInbox + '\n' + unrelatedInbox + '\n');
  seedCursor(bank, 'alpha', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });
  seedCursor(bank, 'beta', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 1 });

  const sharedMsg = {
    n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repoA,
    before: 'reply', msg: 'shared msg',
    sid: 'pf-ses', session: 'pf-ses', sourceEventId: 'ev-pf',
    sourceId: 'claude:pf-ses:ev-pf', provenance: 'owner', provenanceReason: 'human_origin',
    at: new Date(NOW - 1000).toISOString(),
  };

  let betaFail = true;
  const code1 = await runLearn(['--now', new Date(NOW).toISOString()], {
    bank,
    out: () => {},
    reader: () => [sharedMsg],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | shared msg | Shared rule.', cost: 0.1 };
      if (req.input.includes('beta pref')) {
        if (betaFail) throw new Error('synthetic beta sort failure');
        return { text: '1 | ADD | guide | Shared rule.\ni1 | ADD | guide | Beta pref.', cost: 0.1 };
      }
      return { text: '1 | ADD | guide | Shared rule.\ni1 | ADD | guide | Alpha pref.', cost: 0.1 };
    },
  });
  assert.equal(code1, 1);
  assert.match(readFileSync(join(bank, 'groups/alpha/guide.md'), 'utf8'), /- Alpha pref\./);
  assert.equal(readFileSync(join(bank, 'groups/alpha/inbox.jsonl'), 'utf8'), '');
  assert.equal(readFileSync(join(bank, 'groups/beta/inbox.jsonl'), 'utf8'), betaInbox + '\n' + unrelatedInbox + '\n');
  const betaCursor1 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'beta.json'), 'utf8'));
  assert.equal(betaCursor1.lastRunAt, '2026-12-23T00:00:00.000Z');
  const state1 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(state1.events['claude:pf-ses:ev-pf'].groups.alpha.state, 'applied');
  assert.equal(state1.events['claude:pf-ses:ev-pf'].groups.beta.state, 'failed');

  betaFail = false;
  const code2 = await runLearn(['--group', 'beta', '--now', new Date(NOW + 1000).toISOString()], {
    bank,
    out: () => {},
    reader: () => [sharedMsg],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | shared msg | Shared rule.', cost: 0.1 };
      return { text: '1 | ADD | guide | Shared rule.\ni1 | ADD | guide | Beta pref.', cost: 0.1 };
    },
  });
  assert.equal(code2, 0);
  assert.match(readFileSync(join(bank, 'groups/beta/guide.md'), 'utf8'), /- Beta pref\./);
  assert.equal(readFileSync(join(bank, 'groups/beta/inbox.jsonl'), 'utf8'), unrelatedInbox + '\n');
  const state2 = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(state2.events['claude:pf-ses:ev-pf'].groups.alpha.state, 'applied');
  assert.equal(state2.events['claude:pf-ses:ev-pf'].groups.beta.state, 'applied');
});

test('verified sourceLink deduplicates inbox item against chat event without fuzzy text matching', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  const linkedLine = JSON.stringify({
    at: new Date(NOW - 500).toISOString(),
    text: 'different summary text',
    source: 'inbox',
    sourceEventId: 'inbox:link-1',
    provenance: 'owner',
    sourceLink: { sourceId: 'claude:ses-link:u1' },
  });
  put(bank, 'groups/cds/inbox.jsonl', linkedLine + '\n');
  seedCursor(bank, 'cds', { runs: 1 });
  const chatMsg = {
    n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo,
    before: 'reply', msg: 'chat owner words',
    sid: 'ses-link', session: 'ses-link', sourceEventId: 'u1',
    sourceId: 'claude:ses-link:u1', provenance: 'owner', provenanceReason: 'human_origin',
    at: new Date(NOW - 1000).toISOString(),
  };
  let sortInput = '';
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [chatMsg],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | chat owner words | Chat lesson.', cost: 0.1 };
      sortInput = req.input;
      return { text: '1 | ADD | guide | Chat lesson.', cost: 0.1 };
    },
  });
  assert.equal(res.error, undefined);
  assert.equal(sortInput.includes('different summary text'), false);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '');
  const state = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(state.events['claude:ses-link:u1'].groups.cds.state, 'applied');
  assert.equal(state.events['inbox:unknown:inbox:link-1'].groups.cds.state, 'skipped');
});

test('linked inbox entry is retained on invalid scan and unresolved sort, then cleared on retry without duplicates or touching other groups', async () => {
  const { bank, repo, dir } = setup({ autoApply: true });
  put(bank, 'groups/other/group.json', JSON.stringify({ repos: [join(bank, 'other-repo')], bots: [], autoApply: true }));
  const otherInbox = JSON.stringify({ at: new Date(NOW - 400).toISOString(), text: 'keep other group inbox' });
  put(bank, 'groups/other/inbox.jsonl', otherInbox + '\n');
  const linkedLine = JSON.stringify({
    at: new Date(NOW - 500).toISOString(),
    text: 'linked summary text',
    source: 'inbox',
    sourceEventId: 'inbox:link-retry',
    provenance: 'owner',
    sourceLink: { sourceId: 'claude:ses-retry:u1' },
  });
  put(bank, 'groups/cds/inbox.jsonl', linkedLine + '\n');
  seedCursor(bank, 'cds', { runs: 1 });
  const chatMsg = {
    n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo,
    before: 'reply', msg: 'chat owner words',
    sid: 'ses-retry', session: 'ses-retry', sourceEventId: 'u1',
    sourceId: 'claude:ses-retry:u1', provenance: 'owner', provenanceReason: 'human_origin',
    at: new Date(NOW - 1000).toISOString(),
  };

  const scanFail = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [chatMsg],
    ask: async () => ({ text: 'not valid scan format', cost: 0.01 }),
  });
  assert.equal(scanFail.error, undefined);
  assert.ok(scanFail.unsure.some(u => u.text.includes('unprocessed scan line')));
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), linkedLine + '\n');
  const scanFailState = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(scanFailState.events['claude:ses-retry:u1'].groups.cds.state, 'failed');
  assert.equal(scanFailState.events['inbox:unknown:inbox:link-retry'].groups.cds.state, 'failed');
  assert.equal(scanFailState.events['inbox:unknown:inbox:link-retry'].groups.cds.errorCode, 'scan_unprocessed');
  assert.equal(readFileSync(join(bank, 'groups/other/inbox.jsonl'), 'utf8'), otherInbox + '\n');

  const sortFail = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 1000,
    reader: () => [chatMsg],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | chat owner words | Retry lesson.', cost: 0.05 };
      return { text: '1 | BAD_KIND | bogus', cost: 0.05 };
    },
  });
  assert.equal(sortFail.error, undefined);
  assert.ok(sortFail.unsure.some(u => u.text.includes('unprocessed flagged line')));
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), linkedLine + '\n');
  const sortFailState = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(sortFailState.events['claude:ses-retry:u1'].groups.cds.state, 'failed');
  assert.equal(sortFailState.events['inbox:unknown:inbox:link-retry'].groups.cds.state, 'failed');
  assert.equal(sortFailState.events['inbox:unknown:inbox:link-retry'].groups.cds.errorCode, 'flag_unprocessed');
  assert.equal(readFileSync(join(bank, 'groups/other/inbox.jsonl'), 'utf8'), otherInbox + '\n');

  const retryOk = await learnGroup({
    name: 'cds', bank, nowMs: NOW + 2000,
    reader: () => [chatMsg],
    ask: async req => {
      if (req.model === scanModel) return { text: '1 | chat owner words | Retry lesson.', cost: 0.05 };
      return { text: '1 | ADD | guide | Retry lesson.', cost: 0.05 };
    },
  });
  assert.equal(retryOk.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), '');
  const guide = readFileSync(join(dir, 'guide.md'), 'utf8');
  assert.equal(guide.match(/- Retry lesson\./g)?.length, 1);
  const okState = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8'));
  assert.equal(okState.events['claude:ses-retry:u1'].groups.cds.state, 'applied');
  assert.equal(okState.events['inbox:unknown:inbox:link-retry'].groups.cds.state, 'skipped');
  assert.equal(readFileSync(join(bank, 'groups/other/inbox.jsonl'), 'utf8'), otherInbox + '\n');
});

test('private canary lives in local 0600 owner-evidence and never appears in events-state.json or learn cursor', async () => {
  const { bank, repo } = setup({ autoApply: true });
  seedCursor(bank, 'cds', { runs: 1 });
  const canary = 'SM43_PRIVATE_CANARY_TOKEN_774411';
  const msgWithCanary = {
    n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: repo,
    before: `reply ${canary}`, msg: `owner ${canary}`,
    sid: 'ses-canary', session: 'ses-canary', sourceEventId: 'c1',
    sourceId: 'claude:ses-canary:c1', provenance: 'owner', provenanceReason: 'human_origin',
    at: new Date(NOW - 1000).toISOString(),
  };
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW,
    reader: () => [msgWithCanary],
    ask: async req => {
      if (req.model === scanModel) return { text: `1 | ${canary} | Redacted lesson.`, cost: 0.1 };
      return { text: '1 | ADD | guide | Redacted lesson.', cost: 0.1 };
    },
  });
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(bank, '.cache', '.gitignore'), 'utf8'), '*\n');
  const stateRaw = readFileSync(join(bank, '.cache', 'group-learn', 'events-state.json'), 'utf8');
  const cursorRaw = readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8');
  assert.equal(stateRaw.includes(canary), false);
  assert.equal(cursorRaw.includes(canary), false);
  const ref = JSON.parse(stateRaw).events['claude:ses-canary:c1'].evidenceRef;
  const evFile = join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`);
  assert.equal(statSync(evFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(evFile, 'utf8').includes(canary), true);
});

test('messageFingerprint distinguishes events with identical text and equal/null timestamps via sourceEventId', () => {
  const a = { cli: 'claude', sid: 's1', ms: 0, msg: 'same text', sourceEventId: 'e1' };
  const b = { cli: 'claude', sid: 's1', ms: 0, msg: 'same text', sourceEventId: 'e2' };
  const c = { cli: 'claude', sid: 's1', ms: 1234, msg: 'same text', sourceId: 'claude:s1:sid-1' };
  const d = { cli: 'claude', sid: 's1', ms: 1234, msg: 'same text', sourceId: 'claude:s1:sid-2' };
  assert.notEqual(messageFingerprint(a), messageFingerprint(b));
  assert.notEqual(messageFingerprint(c), messageFingerprint(d));
  const legacy1 = { cli: 'claude', sid: 's1', ms: 1234, msg: 'same text' };
  const legacy2 = { cli: 'claude', sid: 's1', ms: 1234, msg: 'same text' };
  assert.equal(messageFingerprint(legacy1), messageFingerprint(legacy2));
});
