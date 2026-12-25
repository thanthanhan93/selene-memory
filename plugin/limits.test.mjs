import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeOrca, putTicket } from './testkit.mjs';

const { default: activate, deactivate } = await import('./worker.mjs');
after(deactivate);

test('board refuses to send an answer over the size limits of the host', async () => {
  for (let i = 0; i < 5100; i++) putTicket('alpha', `bulk-${i}`, {});
  const f = fakeOrca();
  activate(f.orca);
  await assert.rejects(() => f.handlers.board({}), /answer (is|has) .* over the/);
});
