import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmp } from '../bin/testkit.ts';
import { bank, fakeOrca, put, putGroup, resetBank } from './testkit.ts';
import type { BankFileRow, BankSearchHit } from './protocol.ts';

const { default: activate, deactivate } = await import('./worker.ts');

afterEach(() => { deactivate(); resetBank(); rmSync(join(bank, 'me.md'), { force: true }); });

const start = () => { const f = fakeOrca(); activate(f.orca); return f; };
const code = { code: 'invalid_params' };

function seed() {
  putGroup('team', ['/x/alpha', '/x/beta']);
  put('groups/team/guide.md', '# Guide of team\n\n- When you plan work, read `planning.md` first.\n- When you ship, read `shipping.md` first.\n');
  put('groups/team/howto/planning.md', '# Planning\n\nPlan in small steps, see `shipping.md`.\n');
  put('groups/team/howto/shipping.md', '# Shipping\n\nShip it.\n');
  put('groups/team/inbox.jsonl', '{"at":"2026-01-02","text":"remember the milk"}\n');
  put('knowledge/alpha/overview.md', '---\nsummary: What alpha is\ncreated: 2026-01-01\nsource: x\n---\n# Alpha overview\n\nAlpha stores widgets. password=hunter2hunter2\n');
  put('knowledge/alpha/old-fact.md', '---\nsummary: An old fact\ncreated: 2026-01-01\ninvalid_at: 2026-02-03\n---\n# Old fact\n\nNo longer true.\n');
  put('knowledge/global/style.md', '---\nsummary: House style\ncreated: 2026-01-01\n---\n# Style\n\nWrite short sentences about widgets.\n');
  put('me.md', '# Me\n\nPrivate preferences.\n');
}

test('files lists groups/, knowledge/ and me.md with kind, group, repo, summary, when and dead flag', async () => {
  seed();
  const f = start();
  const out = await f.handlers.files({});
  const by = Object.fromEntries(out.files.map((x: BankFileRow) => [x.path, x]));
  assert.deepEqual(Object.keys(by).sort(), [
    'groups/team/group.json', 'groups/team/guide.md', 'groups/team/howto/planning.md', 'groups/team/howto/shipping.md', 'groups/team/inbox.jsonl',
    'knowledge/alpha/old-fact.md', 'knowledge/alpha/overview.md', 'knowledge/global/style.md', 'me.md',
  ]);
  assert.deepEqual([by['groups/team/guide.md'].kind, by['groups/team/guide.md'].group], ['guide', 'team']);
  assert.deepEqual([by['groups/team/howto/planning.md'].kind, by['groups/team/howto/planning.md'].summary], ['howto', 'When you plan work']);
  assert.equal(by['groups/team/inbox.jsonl'].kind, 'gfile');
  assert.deepEqual([by['knowledge/alpha/overview.md'].kind, by['knowledge/alpha/overview.md'].repo, by['knowledge/alpha/overview.md'].group, by['knowledge/alpha/overview.md'].summary, by['knowledge/alpha/overview.md'].dead], ['knowledge', 'alpha', 'team', 'What alpha is', false]);
  assert.equal(by['knowledge/alpha/old-fact.md'].dead, true);
  assert.deepEqual([by['knowledge/global/style.md'].repo, by['knowledge/global/style.md'].group], ['global', '']);
  assert.deepEqual([by['me.md'].kind, by['me.md'].group, by['me.md'].repo, by['me.md'].name, by['me.md'].summary, by['me.md'].dead], ['me', '', '', 'me', '', false]);
  assert.match(by['knowledge/alpha/overview.md'].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(JSON.stringify(out).includes('Private preferences'), false);
});

test('files answers unchanged for its rev until a file changes', async () => {
  seed();
  const f = start();
  const first = await f.handlers.files({});
  assert.deepEqual(await f.handlers.files({ rev: first.rev }), { unchanged: true });
  put('me.md', '# Me\n\nPrivate preferences changed.\n');
  const afterMe = await f.handlers.files({ rev: first.rev });
  assert.notEqual(afterMe.rev, first.rev);
  put('knowledge/alpha/new-note.md', '---\nsummary: New\n---\n# New\n');
  const next = await f.handlers.files({ rev: first.rev });
  assert.notEqual(next.rev, first.rev);
  assert.equal(next.files.some((x: BankFileRow) => x.path === 'knowledge/alpha/new-note.md'), true);
});

test('file serves a guide, a knowledge note and a data file, masked and without frontmatter', async () => {
  seed();
  const f = start();
  const note = await f.handlers.file({ path: 'knowledge/alpha/overview.md' });
  assert.deepEqual([note.path, note.kind, note.repo, note.format, note.title, note.summary], ['knowledge/alpha/overview.md', 'knowledge', 'alpha', 'md', 'Alpha overview', 'What alpha is']);
  assert.match(note.body, /Alpha stores widgets/);
  assert.equal(note.body.includes('hunter2'), false);
  assert.equal(note.body.includes('summary:'), false);
  const dead = await f.handlers.file({ path: 'knowledge/alpha/old-fact.md' });
  assert.equal(dead.invalidAt, '2026-02-03');
  const inbox = await f.handlers.file({ path: 'groups/team/inbox.jsonl' });
  assert.deepEqual([inbox.format, inbox.body.includes('remember the milk')], ['jsonl', true]);
  const group = await f.handlers.file({ path: 'groups/team/group.json' });
  assert.equal(group.format, 'json');
});

test('file returns raw text from line 1 with frontmatter and heading, exact data files, and masks secrets', async () => {
  seed();
  const f = start();
  const note = await f.handlers.file({ path: 'knowledge/alpha/overview.md' });
  assert.equal(note.rawTruncated, false);
  const lines = note.raw.split('\n');
  assert.deepEqual([lines[0], lines[1], lines.includes('# Alpha overview')], ['---', 'summary: What alpha is', true]);
  assert.equal(note.raw.includes('hunter2'), false);
  const jsonl = await f.handlers.file({ path: 'groups/team/inbox.jsonl' });
  assert.equal(jsonl.raw, '{"at":"2026-01-02","text":"remember the milk"}\n');
  assert.equal(jsonl.rawTruncated, false);
  const group = await f.handlers.file({ path: 'groups/team/group.json' });
  assert.equal(group.raw, JSON.stringify({ repos: ['/x/alpha', '/x/beta'], bots: [] }));
});

test('file caps raw at plugin.text_max_bytes with rawTruncated while body keeps its own cut', async () => {
  seed();
  put('knowledge/alpha/big.md', `---\nsummary: Big note\n---\n# Big\n\n${'word '.repeat(50)}\n`);
  const prev = process.env.BANK_PLUGIN_TEXT_MAX_BYTES;
  process.env.BANK_PLUGIN_TEXT_MAX_BYTES = '120';
  try {
    const f = start();
    const out = await f.handlers.file({ path: 'knowledge/alpha/big.md' });
    assert.equal(out.rawTruncated, true);
    assert.equal(Buffer.byteLength(out.raw) <= 120, true);
    assert.equal(out.raw.startsWith('---\nsummary: Big note'), true);
    assert.equal(out.truncated, true);
    assert.equal(Buffer.byteLength(out.body) <= 120, true);
    assert.equal(out.body.includes('summary:'), false);
    assert.equal(out.body.includes('# Big'), false);
    assert.equal(out.body.includes('word'), true);
  } finally {
    if (prev === undefined) delete process.env.BANK_PLUGIN_TEXT_MAX_BYTES;
    else process.env.BANK_PLUGIN_TEXT_MAX_BYTES = prev;
  }
});

test('file serves me.md masked without frontmatter and openFile accepts it', async () => {
  seed();
  put('me.md', '---\nsummary: Me summary\n---\n# Me\n\nPrivate preferences. password=hunter2hunter2\n');
  const f = start();
  const me = await f.handlers.file({ path: 'me.md' });
  assert.deepEqual([me.path, me.kind, me.group, me.repo, me.name, me.format, me.title, me.summary, me.invalidAt], ['me.md', 'me', '', '', 'me', 'md', 'Me', 'Me summary', '']);
  assert.match(me.body, /Private preferences/);
  assert.equal(me.body.includes('hunter2'), false);
  assert.equal(me.body.includes('summary:'), false);
  assert.equal(me.body.includes('# Me'), false);
  assert.match(me.date, /^\d{4}-\d{2}-\d{2}$/);
  const opened = await f.handlers.openFile({ path: 'me.md' });
  assert.deepEqual([opened.ok, opened.path], [true, 'me.md']);
});

test('file refuses .., absolute paths, other folders, odd names and links that leave the served folders', async () => {
  seed();
  const outside = tmp('outside-');
  writeFileSync(join(outside, 'secret.md'), '# Outside secret\n');
  mkdirSync(join(bank, 'knowledge', 'alpha'), { recursive: true });
  symlinkSync(join(outside, 'secret.md'), join(bank, 'knowledge', 'alpha', 'link-out.md'));
  symlinkSync(join(bank, 'me.md'), join(bank, 'knowledge', 'alpha', 'link-me.md'));
  symlinkSync(outside, join(bank, 'knowledge', 'linked-dir'));
  mkdirSync(dirname(join(bank, 'work', 'alpha', 'backlog', 'x.md')), { recursive: true });
  writeFileSync(join(bank, 'work', 'alpha', 'backlog', 'x.md'), '# ticket\n');
  symlinkSync(join(bank, 'work', 'alpha', 'backlog', 'x.md'), join(bank, 'groups', 'team', 'link-ticket.md'));
  symlinkSync(join(bank, 'me.md'), join(bank, 'groups', 'team', 'link-me.md'));
  mkdirSync(join(bank, 'groups', 'learn'), { recursive: true });
  writeFileSync(join(bank, 'groups', 'learn', '2026-12-26.jsonl'), '{"at":"2026-12-26","text":"hidden"}\n');
  const f = start();
  const bad = [
    '../me.md', 'knowledge/../me.md', 'groups/team/../../me.md', join(bank, 'me.md'), './me.md', '/etc/hosts', '', 'work/alpha/backlog/x.md', '.cache/backlog-sync.json',
    'groups/learn/2026-12-26.jsonl', 'groups/learn/guide.md',
    'knowledge', 'groups', 'groups/team', 'knowledge/alpha', 'knowledge/alpha/missing.md', 'knowledge/alpha/link-out.md', 'knowledge/alpha/link-me.md',
    'knowledge/linked-dir/secret.md', 'groups/team/link-ticket.md', 'groups/team/link-me.md', 'knowledge/alpha/overview.md\0.png', 'knowledge/alpha/overview.txt',
    'knowledge\\alpha\\..\\..\\me.md',
    null, 7, {}, [], 'x'.repeat(5000),
  ];
  for (const path of bad) await assert.rejects(() => f.handlers.file({ path }), code, `path ${JSON.stringify(path)}`);
  await assert.rejects(() => f.handlers.file(), code);
  const listed = (await f.handlers.files({})).files.map((x: BankFileRow) => x.path);
  assert.deepEqual(listed.filter((p: string) => /link-|linked-dir|groups\/learn/.test(p)), []);
  assert.equal((await f.handlers.file({ path: 'knowledge/alpha/overview.md' })).kind, 'knowledge');
});

test('groups/learn is hidden from files, file and bankSearch while me.md is searchable and outside the global filter', async () => {
  seed();
  put('groups/learn/2026-12-26.jsonl', '{"at":"2026-12-26","text":"hidden xylophone lesson"}\n');
  put('knowledge/alpha/lesson.md', '---\nsummary: Lesson\n---\n# Lesson\n\nLesson xylophone.\n');
  put('knowledge/global/prefs.md', '---\nsummary: Prefs\n---\n# Prefs\n\nPrivate preferences shared.\n');
  const f = start();
  const listed = (await f.handlers.files({})).files.map((x: BankFileRow) => x.path);
  assert.equal(listed.some((p: string) => p.startsWith('groups/learn/')), false);
  assert.equal(listed.includes('me.md'), true);
  await assert.rejects(() => f.handlers.file({ path: 'groups/learn/2026-12-26.jsonl' }), code);
  const lesson = await f.handlers.bankSearch({ q: 'xylophone' });
  assert.deepEqual(lesson.results.map((r: BankSearchHit) => r.path), ['knowledge/alpha/lesson.md']);
  const prefs = await f.handlers.bankSearch({ q: 'Private preferences' });
  assert.equal(prefs.results.some((r: BankSearchHit) => r.path === 'me.md'), true);
  const glob = await f.handlers.bankSearch({ q: 'Private preferences', group: 'global' });
  assert.deepEqual(glob.results.map((r: BankSearchHit) => r.path), ['knowledge/global/prefs.md']);
});

test('bankSearch finds text in names and bodies, shows a masked snippet, and caps the results', async () => {
  seed();
  for (let i = 0; i < 70; i++) put(`knowledge/beta/note-${i}.md`, `---\nsummary: Note ${i}\n---\n# Note ${i}\n\nAbout gadgets number ${i}.\n`);
  const f = start();
  const widgets = await f.handlers.bankSearch({ q: 'WIDGETS' });
  assert.deepEqual(widgets.results.map((r: BankSearchHit) => r.path).sort(), ['knowledge/alpha/overview.md', 'knowledge/global/style.md']);
  assert.equal(widgets.total, 2);
  const hit = widgets.results.find((r: BankSearchHit) => r.path === 'knowledge/global/style.md');
  assert.deepEqual([hit.before.endsWith('short sentences about '), hit.hit, hit.after], [true, 'widgets', '.']);
  const secret = await f.handlers.bankSearch({ q: 'password' });
  assert.equal(JSON.stringify(secret).includes('hunter2'), false);
  const many = await f.handlers.bankSearch({ q: 'gadgets' });
  assert.deepEqual([many.total, many.results.length], [70, 60]);
  const byName = await f.handlers.bankSearch({ q: 'planning' });
  assert.equal(byName.results[0].path, 'groups/team/howto/planning.md');
  assert.deepEqual((await f.handlers.bankSearch({ q: 'nothing-like-this' })).results, []);
  for (const q of [null, 5, '', '   ', 'x'.repeat(500)]) await assert.rejects(() => f.handlers.bankSearch({ q }), code);
});

test('bankSearch filters by group in the worker before capping results', async () => {
  putGroup('team', ['/x/alpha']);
  putGroup('other', ['/x/beta']);
  put('groups/team/guide.md', '# Team guide\n\nShared keyword here.\n');
  put('knowledge/alpha/a1.md', '# Alpha 1\n\nShared keyword here.\n');
  put('knowledge/alpha/a2.md', '# Alpha 2\n\nShared keyword here.\n');
  put('knowledge/beta/b1.md', '# Beta 1\n\nShared keyword here.\n');
  put('knowledge/global/g1.md', '# Global 1\n\nShared keyword here.\n');
  const prev = process.env.BANK_PLUGIN_SEARCH_RESULTS_MAX;
  process.env.BANK_PLUGIN_SEARCH_RESULTS_MAX = '2';
  try {
    const f = start();
    const team = await f.handlers.bankSearch({ q: 'Shared keyword', group: 'team' });
    assert.equal(team.total, 3);
    assert.equal(team.results.length, 2);
    assert.equal(team.results.every((r: BankSearchHit) => r.group === 'team'), true);

    const other = await f.handlers.bankSearch({ q: 'Shared keyword', group: 'other' });
    assert.equal(other.total, 1);
    assert.deepEqual(other.results.map((r: BankSearchHit) => r.path), ['knowledge/beta/b1.md']);

    const glob = await f.handlers.bankSearch({ q: 'Shared keyword', group: 'global' });
    assert.equal(glob.total, 1);
    assert.deepEqual(glob.results.map((r: BankSearchHit) => r.path), ['knowledge/global/g1.md']);

    await assert.rejects(() => f.handlers.bankSearch({ q: 'Shared', group: 'a/b' }), code);
  } finally {
    if (prev === undefined) delete process.env.BANK_PLUGIN_SEARCH_RESULTS_MAX;
    else process.env.BANK_PLUGIN_SEARCH_RESULTS_MAX = prev;
  }
});
