import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bank, fakeOrca, putDone, putTicket, resetBank } from './testkit.ts';
import type { KanbanCard } from './protocol.ts';

const { default: activate, deactivate } = await import('./worker.ts');

afterEach(() => { deactivate(); resetBank(); });

const start = () => { const f = fakeOrca(); activate(f.orca); return f; };
const fileOf = (project: string, id: string) => join(bank, 'work', project, 'backlog', `${id}.md`);
const statusOf = (project: string, id: string) => /^status: (.*)$/m.exec(readFileSync(fileOf(project, id), 'utf8'))?.[1];

test('an accepted move changes the status in the ticket file and the board shows the new lane', async () => {
  putTicket('alpha', 'al-1', { status: 'ready' });
  const f = start();
  const out = await f.handlers.move({ project: 'alpha', id: 'al-1', status: 'review' });
  assert.equal(out.ok, true);
  assert.match(out.message, /al-1: ready -> review/);
  assert.equal(statusOf('alpha', 'al-1'), 'review');
  const view = await f.handlers.board({});
  assert.equal(view.cards.find((c: KanbanCard) => c.id === 'al-1')?.lane, 'review');
});

test('a move the bank command refuses leaves the file unchanged and answers the command message', async () => {
  putTicket('alpha', 'al-1', { status: 'running' });
  const before = readFileSync(fileOf('alpha', 'al-1'), 'utf8');
  const f = start();
  const out = await f.handlers.move({ project: 'alpha', id: 'al-1', status: 'blocked' });
  assert.equal(out.ok, false);
  assert.match(out.message, /blocked requires --comment/);
  assert.equal(readFileSync(fileOf('alpha', 'al-1'), 'utf8'), before);
});

test('a move into or out of Done is refused before any command runs', async () => {
  putTicket('alpha', 'al-1', { status: 'review' });
  putTicket('alpha', 'al-2', { status: 'done' });
  putDone('alpha', 'old-1', '2026-02-05', 9);
  const before = readFileSync(fileOf('alpha', 'al-1'), 'utf8');
  const f = start();
  await assert.rejects(() => f.handlers.move({ project: 'alpha', id: 'al-1', status: 'done' }), { code: 'invalid_params', message: /Done/ });
  await assert.rejects(() => f.handlers.move({ project: 'alpha', id: 'old-1', status: 'ready' }), { code: 'invalid_params' });
  await assert.rejects(() => f.handlers.move({ project: 'alpha', id: 'al-2', status: 'ready' }), { code: 'invalid_params', message: /Done/ });
  assert.equal(readFileSync(fileOf('alpha', 'al-1'), 'utf8'), before);
});

test('move validates project, id and status', async () => {
  putTicket('alpha', 'al-1', { status: 'ready' });
  const f = start();
  const bad = [
    { project: '../x', id: 'al-1', status: 'review' },
    { project: 'alpha', id: 'a b', status: 'review' },
    { project: 'alpha', id: 'missing', status: 'review' },
    { project: 'alpha', id: 'al-1', status: 'flying' },
    { project: 'alpha', id: 'al-1', status: '--force' },
    { project: 'zzz', id: 'al-1', status: 'review' },
    {},
  ];
  for (const input of bad) await assert.rejects(() => f.handlers.move(input), { code: 'invalid_params' });
  assert.equal(statusOf('alpha', 'al-1'), 'ready');
});
