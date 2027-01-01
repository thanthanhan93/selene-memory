import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { g, mkrepo, put, snapshotTree, tmp } from '../testkit.ts';
import {
  appendInbox, readGroups, resolveGroup, readCases, readInbox, snapshotInboxItems, dropLesson, meDroppedSectionsText, findDroppedCase,
} from './group-memory.ts';

const withHome = (home: string, fn: () => void) => {
  const saved = process.env.HOME;
  process.env.HOME = home;
  try { fn(); }
  finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
};

test('resolveGroup: repo, git worktree, multi-group, none, bot dir, and repo outside every group', () => {
  const bank = tmp('grp-resolve-');
  const repo = mkrepo('grp');
  const other = mkrepo('other');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  assert.deepEqual(resolveGroup(repo, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [], autoApply: false } });
  assert.deepEqual(resolveGroup(other, bank), { kind: 'none' });

  const wt = join(tmp('grp-wt-'), 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'x');
  assert.deepEqual(resolveGroup(wt, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [], autoApply: false } });

  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  assert.deepEqual(resolveGroup(repo, bank), { kind: 'multi', groups: ['cds', 'ops'] });

  const botDir = join(tmp('grp-bot-'), 'OneBot');
  mkdirSync(botDir, { recursive: true });
  const botBank = tmp('grp-bot-bank-');
  put(botBank, 'groups/cds/group.json', JSON.stringify({ repos: [], bots: [botDir] }));
  assert.deepEqual(resolveGroup(botDir, botBank), { kind: 'group', group: { name: 'cds', repos: [], bots: [botDir], autoApply: false } });
  assert.deepEqual(resolveGroup(join(botDir, 'sub'), botBank), { kind: 'group', group: { name: 'cds', repos: [], bots: [botDir], autoApply: false } });
});

test('readGroups expands a leading ~/ in repos and bots against HOME and leaves other paths alone', () => {
  const bank = tmp('grp-tilde-');
  const home = tmp('grp-tilde-home-');
  withHome(home, () => {
    put(bank, 'groups/cds/group.json', JSON.stringify({
      repos: ['~/workspace/app', '/abs/repo', 'rel/repo', '~', '~user/repo'],
      bots: ['~/.orca/bots/Demo'],
    }));
    assert.deepEqual(readGroups(bank), [{
      name: 'cds',
      repos: [join(home, 'workspace/app'), '/abs/repo', 'rel/repo', '~', '~user/repo'],
      bots: [join(home, '.orca/bots/Demo')],
      autoApply: false,
    }]);
  });
});

test('resolveGroup matches a group whose repo and bot are written with ~/', () => {
  const bank = tmp('grp-tilde-match-');
  const home = tmp('grp-tilde-match-home-');
  const repo = join(home, 'workspace/proj');
  const bot = join(home, '.orca/bots/Demo');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bot, { recursive: true });
  withHome(home, () => {
    put(bank, 'groups/cds/group.json', JSON.stringify({ repos: ['~/workspace/proj'], bots: ['~/.orca/bots/Demo'] }));
    assert.deepEqual(resolveGroup(repo, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [bot], autoApply: false } });
    assert.deepEqual(resolveGroup(bot, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: [bot], autoApply: false } });
  });
});

test('resolveGroup skips a repo or bot path missing on this machine without reporting it', () => {
  const bank = tmp('grp-absent-');
  const repo = mkrepo('present');
  const bot = join(tmp('grp-absent-bot-'), 'Bot');
  mkdirSync(bot, { recursive: true });
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo, '/nonexistent/other-machine/repo'], bots: [] }));
  put(bank, 'groups/ops/group.json', JSON.stringify({ repos: [], bots: ['/nonexistent/other-machine/bot', bot] }));
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    assert.deepEqual(resolveGroup(repo, bank), { kind: 'group', group: { name: 'cds', repos: [repo, '/nonexistent/other-machine/repo'], bots: [], autoApply: false } });
    assert.deepEqual(resolveGroup(bot, bank), { kind: 'group', group: { name: 'ops', repos: [], bots: ['/nonexistent/other-machine/bot', bot], autoApply: false } });
    assert.deepEqual(errors, []);
  } finally { console.error = realError; }
});

test('resolveGroup keeps a group whose arrays mix strings and non-strings, using only the strings', () => {
  const bank = tmp('grp-mixed-');
  const repo = mkrepo('mixed');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [1, repo, null], bots: [{}, '/bot'] }));
  assert.deepEqual(resolveGroup(repo, bank), { kind: 'group', group: { name: 'cds', repos: [repo], bots: ['/bot'], autoApply: false } });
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
  writeFileSync(join(dir, 'guide.md'), '\ufeff# Guide é\n\n- old lesson\n- keep lesson\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- old lesson\n- keep howto\n');
  const res = dropLesson('cds', 'old lesson', { bank, now: 1700000000000 });
  assert.deepEqual(res, { removed: 2, files: ['guide.md', 'howto/ops.md'] });
  assert.equal(readFileSync(join(dir, 'guide.md'), 'utf8'), '\ufeff# Guide é\n\n- keep lesson\n');
  assert.equal(readFileSync(join(dir, 'howto', 'ops.md'), 'utf8'), '# Ops\n\n- keep howto\n');
  const cases = readCases('cds', bank);
  const dropped = cases.find(c => c.status === 'dropped');
  assert.ok(dropped);
  assert.equal(findDroppedCase(cases, 'old lesson')?.status, 'dropped');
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
  writeFileSync(join(dir, 'guide.md'), '\ufeff# Guide é\n\n- old lesson\n');
  writeFileSync(join(dir, 'howto', 'ops.md'), '# Ops\n\n- old lesson\n');
  writeFileSync(join(dir, 'cases.jsonl'), JSON.stringify({ text: 'a', lesson: 'a', status: 'active' }) + '\n');
  const modes = { 'guide.md': 0o600, 'howto/ops.md': 0o440, 'cases.jsonl': 0o640 };
  for (const [rel, mode] of Object.entries(modes)) chmodSync(join(dir, rel), mode);
  const before = snapshotTree(dir);
  const guideBytes = readFileSync(join(dir, 'guide.md'));
  const realRename = fs.renameSync;
  const replaced: string[] = [];
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); });
  for (const failing of ['howto/ops.md', 'cases.jsonl']) {
    replaced.length = 0;
    fs.renameSync = (from, to) => {
      if (to === join(dir, failing)) throw new Error(`synthetic rename failure ${failing}`);
      realRename(from, to);
      replaced.push(String(to));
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

test('appendInbox with meta stores optional fields and snapshotInboxItems handles both new and legacy rows', () => {
  const bank = tmp('grp-inbox-meta-');
  const legacyLine = JSON.stringify({ at: '2026-12-23T19:00:00.000Z', text: 'legacy pref' });
  put(bank, 'groups/cds/inbox.jsonl', legacyLine + '\n');
  const saved = appendInbox('cds', 'new pref', {
    bank,
    now: Date.parse('2026-12-23T19:05:00.000Z'),
    meta: { session: 'ses-42', repo: '/repo/a', sourceLink: { sourceId: 'claude:ses-42:u1' } },
  });
  assert.equal(saved.source, 'inbox');
  assert.equal(saved.provenance, 'owner');
  assert.match(saved.sourceEventId, /^inbox:/);
  assert.equal(saved.session, 'ses-42');
  assert.equal(saved.repo, '/repo/a');
  assert.deepEqual(saved.sourceLink, { sourceId: 'claude:ses-42:u1' });

  const raw = readFileSync(join(bank, 'groups/cds/inbox.jsonl'), 'utf8').split('\n').filter(Boolean);
  const { items, malformed } = snapshotInboxItems('cds', raw);
  assert.equal(malformed.length, 0);
  assert.equal(items.length, 2);
  assert.equal(items[0].text, 'legacy pref');
  assert.equal(items[0].sourceEventId, null);
  assert.equal(items[0].session, null);
  assert.equal(items[0].repo, null);
  assert.equal(items[0].sourceLink, null);
  assert.equal(items[1].text, 'new pref');
  assert.equal(items[1].session, 'ses-42');
  assert.equal(items[1].repo, '/repo/a');
  assert.deepEqual(items[1].sourceLink, { sourceId: 'claude:ses-42:u1' });
});
