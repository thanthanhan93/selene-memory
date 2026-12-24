import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { g, mkrepo, put, snapshotTree, tmp } from '../testkit.mjs';
import {
  resolveGroup, redactText, readCases, readInbox, dropLesson, meDroppedSectionsText,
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

test('redactText: a quoted secret value holding spaces is redacted whole, quotes included', () => {
  const cases = [
    ['use password="alpha beta" now', 'use [redacted] now'],
    ["use password='alpha beta' now", 'use [redacted] now'],
    ['password="alphabetagamma delta" now', '[redacted] now'],
    ['Password : "alpha beta gamma"', '[redacted]'],
    ['password is "alpha beta", ok', '[redacted], ok'],
    ["api_key = 'alpha beta'", '[redacted]'],
    ['password="alpha \\"beta gamma" now', '[redacted] now'],
    ['password="alpha beta\\" now', '[redacted] now'],
    ['password="it\'s alpha beta" now', '[redacted] now'],
    ['pass: "alpha beta"', '[redacted]'],
    ["pass là 'alpha beta'", '[redacted]'],
    ['mật khẩu là "alpha beta" nhé', '[redacted] nhé'],
    ["mật khẩu của tôi là: 'alpha beta' nhé", '[redacted] nhé'],
    ['mật mã = "alpha beta"', '[redacted]'],
    ['mã khoá: "alpha beta"', '[redacted]'],
    ['mã khóa là "alpha beta"', '[redacted]'],
    ['password="<alpha beta>"', '[redacted]'],
    ['password="alpha -----BEGIN PRIVATE KEY-----\\nSYNTHETIC\\n-----END PRIVATE KEY-----"', '[redacted]'],
    ['password="alpha beta" and token=\'gamma delta\'', '[redacted] and [redacted]'],
  ];
  for (const [line, want] of cases) assert.equal(redactText(line), want, line);
  for (const line of [
    'he said "alpha beta" about the password',
    'please pass "the salt shaker"',
    'title = "alpha beta"',
    'token = "$VAR"',
    'password: "<your-password>"',
  ]) assert.equal(redactText(line), line);
});

test('redactText: a PEM private-key block is redacted whole, header through END or to end of text', () => {
  const block = '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PRIVATE_KEY_BODY_SAMPLE_123456\n-----END PRIVATE KEY-----';
  const out = redactText(`before\n${block}\nafter`);
  assert.equal(out, 'before\n[redacted]\nafter');
  assert.ok(!out.includes('PRIVATE KEY'));
  assert.ok(!out.includes('SYNTHETIC_PRIVATE_KEY_BODY'));

  const rsa = '-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC_RSA_BODY\n-----END RSA PRIVATE KEY-----';
  assert.equal(redactText(rsa), '[redacted]');

  const noEnd = 'prefix -----BEGIN PRIVATE KEY-----\nSYNTHETIC_UNTERMINATED_BODY\nstill body';
  const outNoEnd = redactText(noEnd);
  assert.equal(outNoEnd, 'prefix [redacted]');
  assert.ok(!outNoEnd.includes('SYNTHETIC_UNTERMINATED_BODY'));
  assert.ok(!outNoEnd.includes('PRIVATE KEY'));

  const joined = 'secret = "-----BEGIN PRIVATE KEY-----\\n" + "SYNTHETIC_JOINED_BODY"';
  assert.doesNotMatch(redactText(joined), /SYNTHETIC_JOINED_BODY|PRIVATE KEY/);
  const led = 'secret = "alpha beta -----BEGIN PRIVATE KEY-----\\n" + "SYNTHETIC_JOINED_BODY"';
  assert.doesNotMatch(redactText(led), /alpha|beta|SYNTHETIC_JOINED_BODY|PRIVATE KEY/);
});

test('readInbox skips malformed lines and leaves the file unchanged', () => {
  const bank = tmp('grp-inbox-read-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'keep me' });
  const raw = line + '\nnot json\n' + JSON.stringify({ at: 'x', text: 42 }) + '\n';
  writeFileSync(join(dir, 'inbox.jsonl'), raw);
  assert.deepEqual(readInbox('cds', bank), [{ at: '2026-12-23T19:00:00.000Z', text: 'keep me' }]);
  assert.equal(readFileSync(join(dir, 'inbox.jsonl'), 'utf8'), raw);
});

test('dropLesson removes guide and howto lines and records the dropped case', () => {
  const bank = tmp('grp-drop-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'guide.md'), '# Guide\n\n- old lesson\n- keep lesson\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- old lesson\n- keep howto\n');
  const res = dropLesson('cds', 'old lesson', { bank, now: 1700000000000 });
  assert.deepEqual(res, { removed: 2, files: ['guide.md', 'howto/ops.md'] });
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), '# Guide\n\n- keep lesson\n');
  assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), '# Ops\n\n- keep howto\n');
  const cases = readCases('cds', bank);
  const dropped = cases.find(c => c.status === 'dropped');
  assert.ok(dropped);
  assert.equal(dropped.text, 'old lesson');
  assert.equal(dropped.lesson, 'old lesson');
  const after = snapshotTree(dir);
  assert.deepEqual(dropLesson('cds', 'Old  Lesson', { bank, now: 1700000001000 }), { removed: 0, files: [] });
  assert.deepEqual(snapshotTree(dir), after);
});

test('dropLesson restores already replaced files when a later rename fails', t => {
  const bank = tmp('grp-drop-rollback-');
  const dir = join(bank, 'groups', 'cds');
  mkdirSync(join(dir, 'howto'), { recursive: true });
  writeFileSync(join(dir, 'guide.md'), Buffer.from('# Guide \xff\n\n- old lesson\n', 'latin1'));
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- old lesson\n');
  writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ text: 'a', lesson: 'a', status: 'active' }) + '\n');
  const modes = { 'guide.md': 0o600, 'howto/ops.md': 0o440, 'cases.jsonl': 0o640 };
  for (const [rel, mode] of Object.entries(modes)) chmodSync(join(dir, rel), mode);
  const before = snapshotTree(dir);
  const guideBytes = readFileSync(join(dir, 'guide.md'));
  const realRename = fs.renameSync;
  const replaced = [];
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); });
  for (const failing of ['howto/ops.md', 'cases.jsonl']) {
    replaced.length = 0;
    fs.renameSync = (from, to) => {
      if (to === join(dir, failing)) throw new Error(`synthetic rename failure ${failing}`);
      realRename(from, to);
      replaced.push(to);
    };
    syncBuiltinESMExports();
    assert.throws(() => dropLesson('cds', 'old lesson', { bank }), new RegExp(`synthetic rename failure ${failing}`));
    assert.ok(replaced.includes(join(dir, 'guide.md')), `${failing}: guide was not replaced before the failure`);
    assert.deepEqual(snapshotTree(dir), before, failing);
    assert.deepEqual(readFileSync(join(dir, 'guide.md')), guideBytes, failing);
    for (const [rel, mode] of Object.entries(modes)) assert.equal(statSync(join(dir, rel)).mode & 0o7777, mode, `${failing}: mode of ${rel}`);
  }
});

test('meDroppedSectionsText keeps only Replies and Decisions sections', () => {
  const bank = tmp('grp-me-');
  put(bank, 'me.md', '## Replies\n- reply line\n\n## Decisions\n- decision line\n\n## Before acting\n- work line\n');
  const text = meDroppedSectionsText(bank);
  assert.match(text, /^# How I work \(me\.md — Replies & Decisions\)\n\n## Replies\n- reply line/);
  assert.match(text, /## Decisions\n- decision line/);
  assert.doesNotMatch(text, /Before acting|work line/);
});
