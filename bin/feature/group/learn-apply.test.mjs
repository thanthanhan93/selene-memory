import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../../testkit.mjs';
import { cfg } from '../../infra/config.mjs';
import { dropLesson } from '../../entity/group-memory.mjs';
import { learnGroup, runLearn } from './learn.mjs';
import { parseModelSpec } from './learn-model.mjs';

const scanModel = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model').model;
const NOW = Date.parse('2026-12-23T20:00:00.000Z');

/** @param {{ autoApply?: unknown }} [opts] */
function setup({ autoApply } = {}) {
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

const seedCursor = (bank, name = 'cds', { lastRunAt = '2026-12-23T00:00:00.000Z', runs = 3, cost = 0, pending = [] } = {}) => {
  const dir = join(bank, '.cache', 'group-learn');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ lastRunAt, cost, runs, pending }) + '\n');
};

test('ADD refused by isDroppedLine counts as processed, clears inbox and moves cursor', async () => {
  const { bank, dir } = setup();
  seedCursor(bank, 'cds', { lastRunAt: '2026-12-23T00:00:00.000Z', runs: 3 });
  dropLesson('cds', 'Old dropped lesson.', { bank, now: NOW });
  writeFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 're-propose dropped' }) + '\n');
  const res = await learnGroup({
    name: 'cds', bank, nowMs: NOW, reader: () => [],
    ask: async () => ({ text: 'i1 | ADD | guide | Old dropped lesson.', cost: 0.1 }),
  });
  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim(), '');
  const cursor = JSON.parse(readFileSync(join(bank, '.cache', 'group-learn', 'cds.json'), 'utf8'));
  assert.equal(cursor.lastRunAt, new Date(NOW).toISOString());
  assert.equal((res.report.match(/skipped dropped line/g) || []).length, 1);
});

test('shared-bot routing: handoff applies only to target, shared applies to both, mutual handoff warns', async () => {
  const base = tmp('group-learn-shared-');
  const bank = join(base, 'bank');
  const bot = join(base, 'bot');
  mkdirSync(bot, { recursive: true });
  for (const name of ['alpha', 'beta']) {
    const dir = join(bank, 'groups', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ repos: [], bots: [bot], autoApply: true }));
    writeFileSync(join(dir, 'guide.md'), `# ${name}\n`);
    writeFileSync(join(dir, 'cases.jsonl'), '');
    writeFileSync(join(dir, 'inbox.jsonl'), '');
    seedCursor(bank, name, { runs: 3 });
  }
  const msgs = [
    { n: 1, ms: NOW - 3000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: '', msg: 'for beta only' },
    { n: 2, ms: NOW - 2000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: '', msg: 'for both groups' },
    { n: 3, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: '', msg: 'nobody wants this' },
  ];
  const printed = [];
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
    bank,
    out: s => printed.push(s),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        return { text: '1 | for beta only | Beta rule.\n2 | for both groups | Both rule.\n3 | nobody wants this | Orphan rule.', cost: 0.1 };
      }
      if (req.input.includes('# guide.md\n# alpha')) {
        assert.match(req.system, /beta/);
        return {
          text: [
            '1 | OTHER_GROUP | beta | belongs to beta',
            '2 | ADD | guide | Both rule.',
            '3 | OTHER_GROUP | beta | maybe beta',
          ].join('\n'),
          cost: 0.1,
        };
      }
      assert.match(req.system, /alpha/);
      return {
        text: [
          '1 | ADD | guide | Beta rule.',
          '2 | ADD | guide | Both rule.',
          '3 | OTHER_GROUP | alpha | maybe alpha',
        ].join('\n'),
        cost: 0.1,
      };
    },
  });
  assert.equal(code, 0);
  const alphaGuide = readFileSync(join(bank, 'groups', 'alpha', 'guide.md'), 'utf8');
  const betaGuide = readFileSync(join(bank, 'groups', 'beta', 'guide.md'), 'utf8');
  assert.ok(!alphaGuide.includes('Beta rule.'));
  assert.ok(betaGuide.includes('Beta rule.'));
  assert.ok(alphaGuide.includes('Both rule.'));
  assert.ok(betaGuide.includes('Both rule.'));
  assert.match(printed.join(''), /unsure:.*nobody wants this/);
});

test('OTHER_GROUP on an inbox item keeps the inbox line and emits a warning', async () => {
  const base = tmp('group-learn-other-group-inbox-');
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
  const inboxLine = JSON.stringify({ at: '2026-12-23T19:59:00.000Z', text: 'belongs to beta only' }) + '\n';
  writeFileSync(join(bank, 'groups', 'alpha', 'inbox.jsonl'), inboxLine);
  const printed = [];
  let sortSystemSeen = '';
  const code = await runLearn(['--group', 'alpha', '--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
    bank,
    out: s => printed.push(s),
    reader: () => [],
    ask: async req => {
      sortSystemSeen = req.system;
      return { text: 'i1 | OTHER_GROUP | beta | belongs to beta', cost: 0.1 };
    },
  });
  assert.equal(code, 0);
  const afterInbox = readFileSync(join(bank, 'groups', 'alpha', 'inbox.jsonl'), 'utf8');
  assert.equal(afterInbox, inboxLine);
  const report = printed.join('');
  assert.match(report, /not applied: OTHER_GROUP is only allowed for transcript lines, not inbox item i1/);
  assert.match(report, /unsure:.*unprocessed inbox line kept.*belongs to beta only/);
  assert.match(sortSystemSeen, /flagged transcript line \(not an inbox line\).*OTHER_GROUP/);
});

test('shared-bot handoff warns as unsure when target group does not flag the message', async () => {
  const base = tmp('group-learn-handoff-none-');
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
  const msgs = [
    { n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: '', msg: 'unflagged by target' },
  ];
  const printed = [];
  let scanCalls = 0;
  const code = await runLearn(['--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
    bank,
    out: s => printed.push(s),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        scanCalls += 1;
        return scanCalls === 1
          ? { text: '1 | unflagged by target | Beta rule.', cost: 0.1 }
          : { text: 'NONE', cost: 0.1 };
      }
      return { text: '1 | OTHER_GROUP | beta | belongs to beta', cost: 0.1 };
    },
  });
  assert.equal(code, 0);
  assert.match(printed.join(''), /unsure:.*unflagged by target/);
});

test('shared-bot handoff warns as unsure when running only --group alpha', async () => {
  const base = tmp('group-learn-handoff-single-');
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
  const msgs = [
    { n: 1, ms: NOW - 1000, d: '2026-12-23T19:59', cli: 'claude', cwd: bot, before: '', msg: 'only alpha ran' },
  ];
  const printed = [];
  const code = await runLearn(['--group', 'alpha', '--now', new Date(NOW).toISOString(), '--since', new Date(NOW - 60_000).toISOString()], {
    bank,
    out: s => printed.push(s),
    reader: () => msgs,
    ask: async req => {
      if (req.model === scanModel) {
        return { text: '1 | only alpha ran | Beta rule.', cost: 0.1 };
      }
      return { text: '1 | OTHER_GROUP | beta | belongs to beta', cost: 0.1 };
    },
  });
  assert.equal(code, 0);
  assert.match(printed.join(''), /unsure:.*only alpha ran/);
});
