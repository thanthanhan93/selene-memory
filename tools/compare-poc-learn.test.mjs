import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCasesPreservation } from './compare-poc-learn.mjs';

const DROPPED = JSON.stringify({
  at: '2026-12-20T00:00:00.000Z',
  text: 'Old words.',
  lesson: 'Old dropped lesson.',
  count: 1,
  status: 'dropped',
  droppedAt: '2026-12-20T00:00:00.000Z',
});
const ACTIVE_HIST = JSON.stringify({
  at: '2026-12-21T00:00:00.000Z',
  text: 'Prior words.',
  lesson: 'Prior active lesson.',
  count: 2,
  status: 'active',
});
const SEEDED = `${DROPPED}\n${ACTIVE_HIST}\n`;

test('checkCasesPreservation passes when historical rows are unchanged and no new rows appear', () => {
  const res = checkCasesPreservation(SEEDED, SEEDED);
  assert.equal(res.ok, true);
});

test('checkCasesPreservation fails when a new raw active row leaks into cases.jsonl', () => {
  const leaked = JSON.stringify({
    at: '2026-12-23T20:00:00.000Z',
    text: 'Always run the smoke test.',
    lesson: 'Run the smoke test.',
    count: 1,
    status: 'active',
  });
  const res = checkCasesPreservation(`${SEEDED}${leaked}\n`, SEEDED);
  assert.equal(res.ok, false);
  assert.match(res.reason, /raw active row leaked/);
});

test('checkCasesPreservation fails when any unexpected new row leaks into cases.jsonl', () => {
  const leaked = JSON.stringify({
    at: '2026-12-23T20:00:00.000Z',
    text: 'Extra.',
    lesson: 'Extra lesson.',
    count: 1,
    status: 'dropped',
  });
  const res = checkCasesPreservation(`${SEEDED}${leaked}\n`, SEEDED);
  assert.equal(res.ok, false);
  assert.match(res.reason, /unexpected new row leaked/);
});

test('checkCasesPreservation fails when historical rows are lost or changed', () => {
  const lost = checkCasesPreservation(`${DROPPED}\n`, SEEDED);
  assert.equal(lost.ok, false);
  assert.match(lost.reason, /lost/);

  const mutated = JSON.stringify({ ...JSON.parse(DROPPED), count: 99 });
  const changed = checkCasesPreservation(`${mutated}\n${ACTIVE_HIST}\n`, SEEDED);
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /changed or lost/);
});
