import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { g, mkrepo, put, tmp } from '../testkit.mjs';
import {
  resolveGroup, redactText, readCases, recordCase, addDroppedCase, clearProcessedInbox,
  snapshotInboxRaw, readInbox, dropLesson, isDroppedLine, meDroppedSectionsText,
} from './group-memory.mjs';

test('resolveGroup: repo, git worktree, multi-group, none, bot dir, and repo outside every group', () => {
  const bank = tmp('grp-resolve-');
  const repo = mkrepo('grp');
  const other = mkrepo('other');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  assert.deepEqual(resolveGroup(repo, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [] } });
  assert.deepEqual(resolveGroup(other, bank), { kind: 'none' });

  const wt = join(tmp('grp-wt-'), 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'x');
  assert.deepEqual(resolveGroup(wt, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [] } });

  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  assert.deepEqual(resolveGroup(repo, bank), { kind: 'multi', groups: ['cds', 'ops'] });

  const botDir = join(tmp('grp-bot-'), 'OneBot');
  mkdirSync(botDir, { recursive: true });
  const botBank = tmp('grp-bot-bank-');
  put(botBank, 'groups/cds/group.json', JSON.stringify({ repos: [], bots: [botDir] }));
  assert.deepEqual(resolveGroup(botDir, botBank), { kind: 'group', group: { name: 'cds', repos: [], bots: [botDir] } });
  assert.deepEqual(resolveGroup(join(botDir, 'sub'), botBank), { kind: 'group', group: { name: 'cds', repos: [], bots: [botDir] } });
});

test('redactText: planted secrets are redacted, ordinary sentences, dates and 42 survive', () => {
  const planted = [
    ['mật khẩu là hunter2', 'hunter2'],
    ['mật khẩu của tôi là hunter2', 'hunter2'],
    ['mật khẩu của mình là abc123', 'abc123'],
    ['mật khẩu của chúng tôi là abc123', 'abc123'],
    ['pass abc.def.1', 'abc.def.1'],
    ['PASSWORD=a.b.c', 'a.b.c'],
    ['password=short123', 'short123'],
    ['AKIAABCDEFGHIJKLMNOP', 'AKIAABCDEFGHIJKLMNOP'],
  ];
  for (const [line, value] of planted) {
    const out = redactText(line);
    assert.ok(!out.includes(value), `${line} leaks ${value}`);
    assert.ok(out.includes('[redacted]'), `${line} lacks redaction marker`);
  }
  const ordinary = [
    'tests pass today',
    'please pass the salt',
    'the tests pass on CI',
    'mật khẩu của tôi rất dài',
    'mật khẩu là gì',
    'nhớ đổi mật khẩu khi xong',
  ];
  for (const line of ordinary) assert.equal(redactText(line), line);
  const kept = [
    'api_key = process.env.FAKE_KEY',
    'token = $VAR',
    'secret = ${SECRET}',
    'password: <your-password>',
    'getPasswordFromVault(arg)',
  ];
  for (const line of kept) assert.equal(redactText(line), line);
  const out = redactText('on 2026-12-23 there were 42 items, id 123456789012, mail a@b.co, phone +84 912 345 678');
  assert.match(out, /2026-12-23/);
  assert.match(out, /\b42\b/);
  assert.ok(!out.includes('123456789012'));
  assert.ok(!out.includes('a@b.co'));
  assert.ok(!out.includes('912 345 678'));
});

test('recordCase on malformed or unreadable cases file throws and never overwrites', (t) => {
  const bank = tmp('grp-cases-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(dir, { recursive: true });
  const casesFile = join(dir, 'cases.jsonl');
  const old = JSON.stringify({ at: '2026-12-20T00:00:00.000Z', text: 'old', lesson: 'Old.', count: 1, status: 'active' }) + '\n';
  const raw = old + 'not valid json\n';
  writeFileSync(casesFile, raw);
  assert.throws(() => recordCase('cds', { text: 'new', lesson: 'New.', at: '2026-12-23T00:00:00.000Z' }, bank), /cases/i);
  assert.equal(readFileSync(casesFile, 'utf8'), raw);
  assert.throws(() => addDroppedCase('cds', { text: 'new', lesson: 'New.', at: '2026-12-23T00:00:00.000Z' }, bank), /cases/i);
  assert.equal(readFileSync(casesFile, 'utf8'), raw);

  writeFileSync(casesFile, old);
  chmodSync(casesFile, 0o000);
  try {
    try { readFileSync(casesFile); t.skip('file mode does not deny read'); return; }
    catch {}
    assert.throws(() => recordCase('cds', { text: 'new', lesson: 'New.', at: '2026-12-23T00:00:00.000Z' }, bank));
  } finally {
    chmodSync(casesFile, 0o644);
  }
  assert.equal(readFileSync(casesFile, 'utf8'), old);
});

test('clearProcessedInbox on unreadable inbox throws and never overwrites; malformed lines are skipped on read', (t) => {
  const bank = tmp('grp-inbox-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(dir, { recursive: true });
  const inboxFile = join(dir, 'inbox.jsonl');
  const line = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'keep me' });
  writeFileSync(inboxFile, line + '\n');
  chmodSync(inboxFile, 0o000);
  try {
    try { readFileSync(inboxFile); t.skip('file mode does not deny read'); return; }
    catch {}
    assert.throws(() => clearProcessedInbox('cds', [line], bank));
  } finally {
    chmodSync(inboxFile, 0o644);
  }
  assert.equal(readFileSync(inboxFile, 'utf8'), line + '\n');

  const bank2 = tmp('grp-inbox-bad-');
  const dir2 = join(bank2, 'groups', 'cds');
  mkdirSync(dir2, { recursive: true });
  const raw = line + '\n' + 'not json\n';
  writeFileSync(join(dir2, 'inbox.jsonl'), raw);
  assert.deepEqual(readInbox('cds', bank2), [{ at: '2026-12-23T19:00:00.000Z', text: 'keep me' }]);
  assert.equal(readFileSync(join(dir2, 'inbox.jsonl'), 'utf8'), raw);
  assert.equal(snapshotInboxRaw('cds', bank2).length, 2);
});

test('recordCase, addDroppedCase, isDroppedLine and dropLesson: drop removes guide and howto lines and records the case', () => {
  const bank = tmp('grp-drop-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- old lesson\n- keep lesson\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- old lesson\n- keep howto\n');
  const active = recordCase('cds', { text: 'Repeated', lesson: 'Lesson.', at: '2026-12-23T00:00:00.000Z' }, bank);
  assert.equal(active.count, 1);
  recordCase('cds', { text: 'Repeated', lesson: 'Lesson.', at: '2026-12-24T00:00:00.000Z' }, bank);
  assert.equal(readCases('cds', bank)[0].count, 2);

  const res = dropLesson('cds', 'old lesson', { bank, now: 1700000000000 });
  assert.deepEqual(res, { removed: 2, files: ['guide.md', 'howto/ops.md'] });
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), '# Guide\n\n- keep lesson\n');
  assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), '# Ops\n\n- keep howto\n');
  const cases = readCases('cds', bank);
  const dropped = cases.find(c => c.status === 'dropped');
  assert.ok(dropped);
  assert.equal(dropped.text, 'old lesson');
  assert.equal(dropped.lesson, 'old lesson');
  assert.equal(isDroppedLine(cases, '- old lesson'), true);
  assert.equal(isDroppedLine(cases, '- keep lesson'), false);
});

test('meDroppedSectionsText keeps only Replies and Decisions sections', () => {
  const bank = tmp('grp-me-');
  put(bank, 'me.md', '## Replies\n- reply line\n\n## Decisions\n- decision line\n\n## Before acting\n- work line\n');
  const text = meDroppedSectionsText(bank);
  assert.match(text, /^# How I work \(me\.md — Replies & Decisions\)\n\n## Replies\n- reply line/);
  assert.match(text, /## Decisions\n- decision line/);
  assert.doesNotMatch(text, /Before acting|work line/);
});
