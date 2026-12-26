import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeOrca, put, putDone, putGroup, putSync, putTicket, resetBank } from './testkit.ts';
import type { BoardCard, BoardPickerGroup, CardKid, DoneItem, DoneSection, TicketComment, TicketKid, TicketLogRef } from './protocol.ts';

const { default: activate, deactivate } = await import('./worker.ts');

afterEach(() => { deactivate(); resetBank(); });

const start = () => { const f = fakeOrca(); activate(f.orca); return f; };

test('a parent card lists its open and done children and the family colour reaches every member', async () => {
  putTicket('alpha', 'par-1', { color: 'rose' });
  putTicket('alpha', 'kid-1', { parent: 'par-1', status: 'running' });
  putTicket('alpha', 'solo-1', {});
  putDone('alpha', 'kid-2', '2026-01-05', 11, { parent: 'par-1' });
  putDone('alpha', 'kid-3', '2026-01-06', 12, { parent: 'par-1' });
  const f = start();
  const view = await f.handlers.board({});
  const par = view.cards.find((c: BoardCard) => c.id === 'par-1');
  assert.deepEqual(par.kids.map((k: CardKid) => [k.key, k.done]).sort(), [['KID-1', false], ['KID-2', true], ['KID-3', true]]);
  assert.equal(par.family, 'par-1');
  assert.equal(par.familyColor, 'rose');
  const kid = view.cards.find((c: BoardCard) => c.id === 'kid-1');
  assert.deepEqual([kid.family, kid.familyColor, kid.parent, kid.parentLabel], ['par-1', 'rose', 'par-1', 'PAR-1']);
  assert.equal(kid.kids, undefined);
  const solo = view.cards.find((c: BoardCard) => c.id === 'solo-1');
  assert.deepEqual([solo.family, solo.kids], ['', undefined]);
  const doneKid = view.done[0].items.find((d: DoneItem) => d.id === 'kid-3');
  assert.deepEqual([doneKid.family, doneKid.familyColor, doneKid.parent, doneKid.parentLabel], ['par-1', 'rose', 'par-1', 'PAR-1']);
});

test('cards carry the PR number and state of the sync cache and the time of the last change', async () => {
  putTicket('alpha', 'al-1', { status: 'review', touched: '2026-03-04T05:06:07.000Z' });
  putTicket('alpha', 'al-2', {});
  putSync({ 'alpha/al-1': { pr: 42, prState: 'OPEN' } });
  const f = start();
  const view = await f.handlers.board({});
  const one = view.cards.find((c: BoardCard) => c.id === 'al-1'), two = view.cards.find((c: BoardCard) => c.id === 'al-2');
  assert.deepEqual([one.pr, one.prState, two.pr, two.prState], [42, 'OPEN', null, null]);
  assert.equal(one.changedMs, Date.parse('2026-03-04T05:06:07.000Z'));
  assert.equal(typeof two.changedMs, 'number');
});

test('the Done slice holds the 5 newest tickets of each group inside the picked scope', async () => {
  putTicket('alpha', 'al-1', {});
  putGroup('team', ['/x/alpha', '/x/beta']);
  putGroup('crew', ['/x/gamma']);
  for (let d = 1; d <= 6; d++) {
    putDone('alpha', `a-${d}`, `2026-02-0${d}`, 10 + d);
    putDone('beta', `b-${d}`, `2026-02-0${d}`, 20 + d);
    putDone('gamma', `c-${d}`, `2026-02-0${d}`, 30 + d);
  }
  const f = start();
  const sections = async (input: Record<string, unknown>) => Object.fromEntries((await f.handlers.board(input)).done.map((s: DoneSection) => [s.group, s]));
  const all = await sections({});
  assert.deepEqual([all.team.total, all.team.items.length, all.crew.total, all.crew.items.length], [12, 5, 6, 5]);
  assert.deepEqual(all.team.items.map((d: DoneItem) => d.id), ['a-6', 'b-6', 'a-5', 'b-5', 'a-4']);
  const team = await sections({ scope: 'g:team' });
  assert.deepEqual(Object.keys(team), ['team']);
  const repo = await sections({ scope: 'r:beta' });
  assert.deepEqual([repo.team.total, repo.team.items.map((d: DoneItem) => d.id)], [6, ['b-6', 'b-5', 'b-4', 'b-3', 'b-2']]);
  const more = await sections({ scope: 'r:beta', doneMore: 20 });
  assert.equal(more.team.items.length, 6);
});

test('the Done slice follows the parent filter and the search text, and the picker counts follow them too', async () => {
  putTicket('alpha', 'par-1', {});
  putTicket('alpha', 'al-2', { title: 'Needle in the stack' });
  putTicket('beta', 'be-1', {});
  putGroup('team', ['/x/alpha', '/x/beta']);
  putDone('alpha', 'k-1', '2026-02-01', 1, { parent: 'par-1' });
  putDone('alpha', 'k-2', '2026-02-02', 2);
  const f = start();
  const byParent = await f.handlers.board({ parent: 'par-1' });
  assert.deepEqual(byParent.done[0].items.map((d: DoneItem) => d.id), ['k-1']);
  assert.equal(byParent.parentLabel, 'PAR-1');
  const picker = await f.handlers.board({ scope: 'r:beta' });
  assert.deepEqual(picker.groups, [{ name: 'team', count: 3, projects: [{ name: 'alpha', count: 2 }, { name: 'beta', count: 1 }] }]);
  const found = await f.handlers.board({ q: 'needle' });
  assert.deepEqual(found.cards.map((c: BoardCard) => c.id), ['al-2']);
  assert.deepEqual(found.groups[0].projects, [{ name: 'alpha', count: 1 }]);
  assert.equal(found.total, 1);
});

test('projects outside every group are listed under an unnamed group last', async () => {
  putTicket('alpha', 'al-1', {});
  putTicket('loose', 'lo-1', {});
  putGroup('team', ['/x/alpha']);
  const f = start();
  const view = await f.handlers.board({});
  assert.deepEqual(view.groups.map((g: BoardPickerGroup) => g.name), ['team', '']);
  assert.equal(view.cards.find((c: BoardCard) => c.id === 'lo-1')?.group, '');
});

test('ticket answers the detail of an open ticket without touching the board answer', async () => {
  putTicket('alpha', 'par-1', { title: 'Parent one' });
  putTicket('alpha', 'al-1', {
    title: 'Detail me', parent: 'par-1', waitsOn: 'owner picks', assignee: 'bot-1', body: 'Note with password=hunter2 inside',
    comments: ['- 2026-02-01 10:00 owner: first word', '- 2026-02-02 11:30 bot-1: second word', '  continued line'],
  });
  putDone('alpha', 'kid-1', '2026-02-05', 9, { parent: 'al-1' });
  put('work/alpha/log/2026-02-03-0900-al-1-build.md', '---\nclosed: 2026-02-03T10:00:00.000Z\n---\nLog text\n');
  put('work/alpha/log/2026-02-03-0905-other-9-build.md', 'Other log\n');
  put('work/alpha/log/archive/2026-01-01-0900-al-1-old.md', 'Old log\n');
  putGroup('team', ['/x/alpha']);
  const f = start();
  const t = await f.handlers.ticket({ project: 'alpha', id: 'al-1' });
  assert.deepEqual([t.key, t.title, t.kind, t.lane, t.group, t.project, t.assignee, t.created, t.waitsOn, t.done], ['AL-1', 'Detail me', 'feat', 'todo', 'team', 'alpha', 'bot-1', '2026-01-02', 'owner picks', false]);
  assert.deepEqual(t.todos, [{ on: false, text: 'first step' }, { on: true, text: 'second step' }]);
  assert.deepEqual(t.comments.map((c: TicketComment) => [c.d, c.h, c.w, c.t]), [['2026-02-01', '10:00', 'owner', 'first word'], ['2026-02-02', '11:30', 'bot-1', 'second word\n  continued line']]);
  assert.equal(t.notes, 'Note with password=[redacted] inside');
  assert.deepEqual(t.parent && [t.parent.id, t.parent.key, t.parent.title], ['par-1', 'PAR-1', 'Parent one']);
  assert.deepEqual(t.kids.map((k: TicketKid) => [k.key, k.done]), [['KID-1', true]]);
  assert.deepEqual(t.logs.map((l: TicketLogRef) => l.name), ['2026-02-03-0900-al-1-build.md', 'archive/2026-01-01-0900-al-1-old.md']);
  assert.equal(t.intent, 'Do the thing');
});

test('ticket answers a done ticket with its finish date and PR', async () => {
  putDone('alpha', 'old-1', '2026-02-05', 77);
  const f = start();
  const t = await f.handlers.ticket({ project: 'alpha', id: 'old-1' });
  assert.deepEqual([t.done, t.lane, t.doneDate, t.pr, t.title], [true, 'done', '2026-02-05', 77, 'Finished old-1']);
});

test('ticket and log refuse unknown tickets and unsafe names with invalid_params', async () => {
  putTicket('alpha', 'al-1', {});
  put('work/alpha/log/2026-02-03-0900-al-1-build.md', 'Log text\n');
  const f = start();
  for (const bad of [{ project: 'alpha', id: 'nope' }, { project: '../x', id: 'al-1' }, { project: 'alpha', id: 'a b' }, {}, { project: 'zzz', id: 'al-1' }]) {
    await assert.rejects(() => f.handlers.ticket(bad), { code: 'invalid_params' });
  }
  const ok = await f.handlers.log({ project: 'alpha', name: '2026-02-03-0900-al-1-build.md' });
  assert.equal(ok.text, 'Log text\n');
  for (const bad of [{ project: 'alpha', name: '../backlog/al-1.md' }, { project: 'alpha', name: '/etc/passwd' }, { project: 'alpha', name: 'archive/../x.md' }, { project: 'alpha', name: 'missing.md' }, { project: 'alpha', name: 'x.txt' }]) {
    await assert.rejects(() => f.handlers.log(bad), { code: 'invalid_params' });
  }
});

test('ticket text is clipped to the text limit and says so', async () => {
  process.env.BANK_PLUGIN_TEXT_MAX_BYTES = '200';
  try {
    putTicket('alpha', 'al-1', { body: 'x'.repeat(5000) });
    const f = start();
    const t = await f.handlers.ticket({ project: 'alpha', id: 'al-1' });
    assert.equal(t.notes.length <= 200, true);
    assert.equal(t.truncated, true);
  } finally { delete process.env.BANK_PLUGIN_TEXT_MAX_BYTES; }
});
