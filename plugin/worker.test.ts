import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { g, tmp } from '../bin/testkit.ts';
import { fakeOrca, put, putDone, putGroup, putTicket, resetBank } from './testkit.ts';
import type { BoardCard, DoneItem, DoneSection } from './protocol.ts';

const { default: activate, deactivate } = await import('./worker.ts');

afterEach(() => { deactivate(); resetBank(); });

const start = (opts?: any) => { const f = fakeOrca(opts); activate(f.orca); return f; };

test('board answers the status columns of a synthetic bank without any ticket body', async () => {
  putTicket('alpha', 'al-1', { status: 'running', title: 'Build the thing', body: 'SECRET-BODY-MARKER' });
  putTicket('alpha', 'al-2', { status: 'review', title: 'Review the thing', waitsOn: 'owner decides' });
  putTicket('beta', 'be-1', { status: 'triage', intent: '' });
  putGroup('team', ['/x/alpha', '/x/beta']);
  const f = start();
  const view = await f.handlers.board({});
  assert.deepEqual(view.lanes, ['triage', 'todo', 'ready', 'running', 'review', 'blocked']);
  const lanes = Object.fromEntries(view.cards.map((c: BoardCard) => [c.id, c.lane]));
  assert.deepEqual(lanes, { 'al-1': 'running', 'al-2': 'review', 'be-1': 'triage' });
  const al1 = view.cards.find((c: BoardCard) => c.id === 'al-1');
  assert.deepEqual([al1.key, al1.title, al1.kind, al1.project, al1.group, al1.todoDone, al1.todoTotal], ['AL-1', 'Build the thing', 'feat', 'alpha', 'team', 1, 2]);
  assert.equal(JSON.stringify(view).includes('SECRET-BODY-MARKER'), false);
  assert.equal(typeof view.pollMs, 'number');
});

test('board answers unchanged until a ticket changes, then answers the new view', async () => {
  putTicket('alpha', 'al-1', { status: 'ready' });
  const f = start();
  const first = await f.handlers.board({});
  assert.deepEqual(await f.handlers.board({ rev: first.rev }), { unchanged: true });
  putTicket('alpha', 'al-1', { status: 'blocked', title: 'A longer title than before' });
  const next = await f.handlers.board({ rev: first.rev });
  assert.notEqual(next.rev, first.rev);
  assert.equal(next.cards[0].lane, 'blocked');
  const other = await f.handlers.board({ rev: next.rev, q: 'longer' });
  assert.notEqual(other.unchanged, true);
});

test('board masks secrets in ticket text', async () => {
  putTicket('alpha', 'al-1', { title: 'Rotate password=hunter2 and token: abc', waitsOn: 'api_key=zz9' });
  const f = start();
  const { cards: [card] } = await f.handlers.board({});
  assert.equal(card.title, 'Rotate password=[redacted] and token: [redacted]');
  assert.equal(card.waitsOn, 'api_key=[redacted]');
});

test('board sends the newest done tickets of each group with totals and the PR from the done line', async () => {
  putTicket('alpha', 'al-1', {});
  putGroup('team', ['/x/alpha']);
  for (let d = 1; d <= 7; d++) putDone('alpha', `old-${d}`, `2026-01-0${d}`, 100 + d);
  const f = start();
  const view = await f.handlers.board({});
  const team = view.done.find((s: DoneSection) => s.group === 'team');
  assert.equal(team.total, 7);
  assert.deepEqual(team.items.map((d: DoneItem) => d.id), ['old-7', 'old-6', 'old-5', 'old-4', 'old-3']);
  assert.equal(team.items[0].pr, 107);
  const more = await f.handlers.board({ doneMore: 2 });
  assert.equal(more.done.find((s: DoneSection) => s.group === 'team').items.length, 7);
  const found = await f.handlers.board({ q: 'old-2' });
  assert.deepEqual(found.done.find((s: DoneSection) => s.group === 'team').items.map((d: DoneItem) => d.id), ['old-2']);
});

test('board scope narrows cards to a group or a repo, and parent to a ticket and its children', async () => {
  putTicket('alpha', 'al-1', {});
  putTicket('alpha', 'al-2', { parent: 'al-1' });
  putTicket('beta', 'be-1', {});
  putTicket('gamma', 'ga-1', {});
  putGroup('team', ['/x/alpha', '/x/beta']);
  const f = start();
  const ids = async (input: Record<string, unknown>) => (await f.handlers.board(input)).cards.map((c: BoardCard) => c.id).sort();
  assert.deepEqual(await ids({ scope: 'g:team' }), ['al-1', 'al-2', 'be-1']);
  assert.deepEqual(await ids({ scope: 'r:gamma' }), ['ga-1']);
  assert.deepEqual(await ids({ parent: 'al-1' }), ['al-1', 'al-2']);
  assert.deepEqual(await ids({ q: 'AL-2' }), ['al-2']);
});

test('board refuses a malformed request with invalid_params', async () => {
  const f = start();
  for (const bad of [{ scope: '../x' }, { scope: 'r:a/b' }, { parent: 'a b' }, { q: 5 }, { doneMore: -1 }, { doneMore: 1.5 }]) {
    await assert.rejects(() => f.handlers.board(bad), { code: 'invalid_params' });
  }
});

test('status bar counts what waits on the owner, review and blocked, and updates when a ticket changes', async () => {
  putTicket('alpha', 'al-1', { status: 'review', waitsOn: 'owner picks' });
  putTicket('alpha', 'al-2', { status: 'review' });
  putTicket('alpha', 'al-3', { status: 'blocked' });
  putTicket('alpha', 'al-4', { status: 'running' });
  const f = start();
  await f.waitFor('statusBar.update');
  const [first] = f.callsOf('statusBar.update');
  assert.equal(first.params.id, 'bank');
  assert.equal(first.params.text, '☾ Bank !1 ◎1 ⊘1');
  assert.equal(first.params.tone, 'warning');
  assert.match(first.params.tooltip, /! chờ bạn: AL-1\. ◎ review: AL-2\. ⊘ blocked: AL-3\./);
  putTicket('alpha', 'al-1', { status: 'running', title: 'Moved on, no longer waiting' });
  await f.waitFor('statusBar.update', 2);
  const last = f.callsOf('statusBar.update').at(-1);
  assert.equal(last?.params.text, '☾ Bank ◎1 ⊘1');
  assert.equal(last?.params.tone, 'neutral');
});

test('status bar shows the bare label when nothing waits', async () => {
  putTicket('alpha', 'al-1', { status: 'ready' });
  const f = start();
  await f.waitFor('statusBar.update');
  const [u] = f.callsOf('statusBar.update');
  assert.equal(u.params.text, '☾ Bank');
  assert.equal(u.params.tone, 'neutral');
  assert.match(u.params.tooltip, /Không có việc nào chờ bạn/);
});

test('the open command creates Bank.bankboard in the focused workspace, hides it from git and opens it through the host', async () => {
  const dir = tmp('plugin-ws-');
  g(dir, 'init', '-q');
  const f = start({ context: { workspaceId: 'w1' }, workspaces: [{ id: 'w1', path: dir, hostId: 'local' }] });
  assert.equal(await f.commands['bank.open'](), 'Đã mở Bank');
  const file = join(dir, 'Bank.bankboard');
  assert.equal(existsSync(file), true);
  assert.deepEqual(f.callsOf('editor.open').map(c => c.params), [{ workspaceId: 'w1', path: file }]);
  await f.commands['bank.open']();
  const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.equal(exclude.filter(l => l === 'Bank.bankboard').length, 1);
  assert.equal(g(dir, 'status', '--porcelain'), '');
});

test('the open command opens nothing for a remote workspace or when no workspace is focused', async () => {
  const dir = tmp('plugin-ws-');
  mkdirSync(join(dir, 'x'));
  const remote = start({ context: { workspaceId: 'w1' }, workspaces: [{ id: 'w1', path: dir, hostId: 'ssh:box' }] });
  assert.match(await remote.commands['bank.open'](), /workspace/);
  assert.equal(remote.callsOf('editor.open').length, 0);
  assert.equal(existsSync(join(dir, 'Bank.bankboard')), false);
  const none = start();
  assert.match(await none.commands['bank.open'](), /workspace/);
  assert.equal(none.callsOf('editor.open').length, 0);
});

test('openFile creates one Bank.bankread kept out of git, posts bank.open, and updates currentFile', async () => {
  const dir = tmp('plugin-ws-');
  g(dir, 'init', '-q');
  put('groups/team/guide.md', '# Guide\n');
  put('knowledge/global/note.md', '# Note\n');
  const f = start({ context: { workspaceId: 'w1' }, workspaces: [{ id: 'w1', path: dir, hostId: 'local' }] });
  assert.deepEqual(await f.handlers.currentFile({}), { path: '', id: '' });

  const first = await f.handlers.openFile({ path: 'groups/team/guide.md' });
  const file = join(dir, 'Bank.bankread');
  assert.equal(first.ok, true);
  assert.equal(first.path, 'groups/team/guide.md');
  assert.equal(first.opened, true);
  assert.equal(first.message, '');
  assert.ok(typeof first.id === 'string' && first.id.length > 0);
  assert.equal(existsSync(file), true);
  assert.deepEqual(await f.handlers.currentFile({}), { path: 'groups/team/guide.md', id: first.id });
  assert.deepEqual(f.callsOf('editor.open').map(c => c.params), [{ workspaceId: 'w1', path: file }]);
  assert.deepEqual(f.posts, [{ event: 'bank.open', payload: { path: 'groups/team/guide.md', id: first.id } }]);

  const second = await f.handlers.openFile({ path: 'knowledge/global/note.md' });
  assert.equal(second.ok, true);
  assert.equal(second.path, 'knowledge/global/note.md');
  assert.ok(typeof second.id === 'string' && second.id !== first.id);
  assert.deepEqual(await f.handlers.currentFile({}), { path: 'knowledge/global/note.md', id: second.id });
  assert.deepEqual(f.callsOf('editor.open').map(c => c.params), [
    { workspaceId: 'w1', path: file },
    { workspaceId: 'w1', path: file },
  ]);
  assert.deepEqual(f.posts.at(-1), { event: 'bank.open', payload: { path: 'knowledge/global/note.md', id: second.id } });
  const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.equal(exclude.filter(l => l === 'Bank.bankread').length, 1);
  assert.equal(g(dir, 'status', '--porcelain'), '');
});

test('openFile refuses invalid or unsafe paths with invalid_params', async () => {
  const f = start();
  for (const bad of ['../me.md', 'work/alpha/backlog/a-1.md', '/etc/passwd', '', 'groups/team/../../me.md']) {
    await assert.rejects(() => f.handlers.openFile({ path: bad }), { code: 'invalid_params' });
  }
  assert.equal(f.posts.length, 0);
  assert.deepEqual(await f.handlers.currentFile({}), { path: '', id: '' });
});
