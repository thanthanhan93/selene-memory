import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, SCRIPT, snapshotTree } from '../../testkit.mjs';
import { spawnProc } from '../../testkit/proc.mjs';
import { cfg } from '../../infra/config.mjs';
import { appendInbox, dropLesson } from '../../entity/group-memory.mjs';
import { learnGroup, runLearn } from './group-learn.mjs';

const scanModel = cfg('group_memory.learn_scan_model');
const NOW = Date.parse('2026-12-23T20:00:00.000Z');

function setup() {
  const base = tmp('group-learn-');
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
  const { bank, repo, dir } = setup();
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
  assert.deepEqual(cursor, { lastRunAt: new Date(NOW).toISOString(), cost: 0.5, runs: 4, pending: [] });
  assert.match(res.report, /# Learning report cds /);
  assert.match(res.report, /before: \(none\)/);
  assert.match(res.report, /after: - Run the smoke test first\./);
  assert.match(res.report, /owner words: "always run the smoke test"/);
  assert.match(res.report, /me\.md proposal \(not applied\): Keep replies short\./);
});

test('trial rule: run 3 proposes only, run 4 edits guide and howto and never me.md', async () => {
  const propose = setup();
  writeFileSync(join(propose.dir, 'inbox.jsonl'), twoLineInbox());
  const guideBefore = readFileSync(join(propose.dir, 'guide.md'), 'utf8');
  const howtoBefore = readFileSync(join(propose.dir, 'howto', 'ops.md'), 'utf8');
  const meBefore = readFileSync(join(propose.bank, 'me.md'), 'utf8');
  seedCursor(propose.bank, 'cds', { runs: 2 });
  const res3 = await learnGroup({
    name: 'cds', bank: propose.bank, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(propose.repo, 'always run the smoke test')],
  });
  assert.equal(res3.error, undefined);
  assert.equal(readFileSync(join(propose.dir, 'guide.md'), 'utf8'), guideBefore);
  assert.equal(readFileSync(join(propose.dir, 'howto', 'ops.md'), 'utf8'), howtoBefore);
  assert.equal(readFileSync(join(propose.bank, 'me.md'), 'utf8'), meBefore);
  assert.deepEqual(res3.changed, []);
  assert.match(res3.report, /- guide\.md \(proposed, not applied\)/);
  assert.match(res3.report, /- howto\/ops\.md \(proposed, not applied\)/);
  assert.match(res3.report, /me\.md proposal \(not applied\): Keep replies short\./);
  assert.equal(JSON.parse(readFileSync(join(propose.bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).runs, 3);

  const apply = setup();
  writeFileSync(join(apply.dir, 'inbox.jsonl'), twoLineInbox());
  const meApplyBefore = readFileSync(join(apply.bank, 'me.md'), 'utf8');
  seedCursor(apply.bank, 'cds', { runs: 3 });
  const res4 = await learnGroup({
    name: 'cds', bank: apply.bank, nowMs: NOW, sinceMs: 0, ask: askAll,
    reader: () => [msg(apply.repo, 'always run the smoke test')],
  });
  assert.equal(res4.error, undefined);
  assert.match(readFileSync(join(apply.dir, 'guide.md'), 'utf8'), /- Run the smoke test first\./);
  assert.match(readFileSync(join(apply.dir, 'howto', 'ops.md'), 'utf8'), /- Do the smoke test before opening a PR\./);
  assert.equal(readFileSync(join(apply.bank, 'me.md'), 'utf8'), meApplyBefore);
  assert.match(res4.report, /- guide\.md\n/);
  assert.match(res4.report, /me\.md proposal \(not applied\): Keep replies short\./);
  assert.equal(JSON.parse(readFileSync(join(apply.bank, '.cache', 'group-learn', 'cds.json'), 'utf8')).runs, 4);
});

test('lines added during the run survive while processed lines clear, and the report carries the change', async () => {
  const { bank, dir } = setup();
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
  const { bank, repo, dir } = setup();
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
  const badAsks = [
    { prefix: 'throw', ask: async () => { throw new Error('model down'); }, error: /model down/ },
    { prefix: 'garbage', ask: async req => (req.model === scanModel ? { text: 'looks fine', cost: 0.1 } : { text: '', cost: 0.1 }), error: /scan/i },
  ];
  for (const { prefix, ask, error } of badAsks) {
    const { bank, repo, dir } = setup();
    writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'check the smoke test first' }) + '\n');
    writeFileSync(join(dir, 'cases.jsonl'), casesRaw);
    seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T19:59:00.000Z', runs: 3 });
    const files = [join(dir, 'inbox.jsonl'), join(dir, 'guide.md'), join(dir, 'cases.jsonl'), join(bank, '.cache', 'group-learn', 'cds.json')];
    const before = files.map(f => readFileSync(f, 'utf8'));
    const res = await learnGroup({
      name: 'cds', bank, dry: false, nowMs: NOW, sinceMs: 0, ask,
      reader: () => [msg(repo, 'always run the smoke test')],
    });
    assert.match(res.error ?? '', error, prefix);
    assert.deepEqual(files.map(f => readFileSync(f, 'utf8')), before, prefix);
  }
});

test('report write failure leaves inbox, guide, howto, cases and cursor bytes unchanged', async () => {
  const { bank, dir } = setup();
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
    const { bank, dir } = setup();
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

function cliSetup(prefix, names) {
  const base = tmp(prefix);
  const home = join(base, 'home');
  const bank = join(base, 'bank');
  const repo = join(base, 'repo');
  const stubs = join(base, 'stubs');
  for (const d of [home, bank, repo, stubs]) mkdirSync(d, { recursive: true });
  for (const name of names) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [repo], bots: [] }));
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

test('CLI without --group learns all groups with the stub claude model', async t => {
  const { home, bank, repo, stubs } = cliSetup('group-learn-cli-all-', ['cds', 'ops']);
  seedCursor(bank, 'cds', { runs: 3 });
  seedCursor(bank, 'ops', { runs: 3 });
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env: cliEnv(home, bank, stubs), cwd: repo, t }).done;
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
  const res = await spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--dry', '--now', new Date(NOW).toISOString(), '--since', '2026-12-20T00:00:00.000Z'], { env: cliEnv(home, bank, stubs), cwd: repo, t }).done;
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
  const child = spawnProc(process.execPath, [SCRIPT, 'group', 'learn', '--group', 'cds', '--now', new Date(NOW).toISOString()], { env: cliEnv(home, bank, stubs), cwd: repo, t });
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
