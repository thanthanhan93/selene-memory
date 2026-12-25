import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { tmp } from '../testkit.mjs';
import { today } from '../infra/time.mjs';
import { LEARN_RECEIPT_VERSION, readReceipt, receiptPath, writeReceipt } from './learn-receipt.mjs';

test('writeReceipt and readReceipt round-trip valid empty receipt and distinguish missing', () => {
  const bank = tmp('receipt-bank-');
  const date = today();
  assert.equal(readReceipt(date, 'missing-run', bank), null);

  const receipt = {
    version: LEARN_RECEIPT_VERSION,
    date,
    runId: 'run-empty-1',
    startedAt: '2026-12-25T10:00:00.000Z',
    finishedAt: '2026-12-25T10:00:02.000Z',
    ok: true,
    groups: [
      { group: 'alpha', status: 'ok', created: [], updated: [], previouslyCommitted: [], errors: [] },
    ],
  };
  const path = writeReceipt(receipt, bank);
  assert.equal(path, receiptPath(date, 'run-empty-1', bank));
  assert.equal(existsSync(path), true);
  assert.ok(statSync(path).isFile());
  assert.deepEqual(readReceipt(date, 'run-empty-1', bank), receipt);
});

test('writeReceipt validates proposal references and rejects invalid date/runId', () => {
  const bank = tmp('receipt-bank-');
  const date = today();
  assert.throws(() => receiptPath('not-a-date', 'r1', bank), /invalid receipt date/);
  assert.throws(() => receiptPath(date, '../bad', bank), /invalid receipt runId/);
  assert.throws(() => writeReceipt({
    version: LEARN_RECEIPT_VERSION,
    date,
    runId: 'bad-ref',
    startedAt: '2026-12-25T10:00:00.000Z',
    finishedAt: '2026-12-25T10:00:01.000Z',
    ok: true,
    groups: [
      { group: 'alpha', status: 'ok', created: [{ day: date, number: 0 }], updated: [], previouslyCommitted: [], errors: [] },
    ],
  }, bank), /created must be an array/);
});
