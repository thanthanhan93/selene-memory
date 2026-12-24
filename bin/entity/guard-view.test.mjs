import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkbank, putGuard, putSignals } from '../testkit.mjs';
import { readGuards } from './guard.mjs';
import { readSignals } from './guard-signal.mjs';
import { today } from '../infra/time.mjs';
import { eventsOf, findGuard, tally, byVersion } from './guard-view.mjs';

const NOW = new Date('2026-11-02T10:00:00Z');
/** @param {number} min */
const at = min => new Date(NOW.getTime() + min * 60000);
const bank = () => mkbank();
/** @param {string} guard @param {string} kind @param {Record<string, unknown>} [extra] */
const rec = (guard, kind, extra = {}) => ({ guard, version: 'v1', kind, ...extra });

test('eventsOf: string, list, absent', () => {
  assert.deepEqual(eventsOf({ event: 'before-tool' }), ['before-tool']);
  assert.deepEqual(eventsOf({ event: ['before-tool', 'after-tool'] }), ['before-tool', 'after-tool']);
  assert.deepEqual(eventsOf({}), []);
});

test('findGuard: unknown id -> error unknown, path-shaped ids match nothing', () => {
  const b = bank();
  putGuard(b, 'global', 'real');
  const gs = readGuards(b);
  for (const id of ['nope', '../x', 'a/b', '.removed', '']) assert.deepEqual(findGuard(gs, id), { error: 'unknown' }, JSON.stringify(id));
});

test('findGuard: one match returns the guard; two scopes -> ambiguous with both scopes; --scope picks one', () => {
  const b = bank();
  putGuard(b, 'global', 'one');
  putGuard(b, 'global', 'both');
  putGuard(b, 'proj', 'both');
  const gs = readGuards(b);
  const one = findGuard(gs, 'one');
  assert.ok(one.guard);
  assert.equal(one.guard.scope, 'global');
  assert.deepEqual(findGuard(gs, 'both'), { error: 'ambiguous', scopes: ['global', 'proj'] });
  const bothProj = findGuard(gs, 'both', 'proj');
  assert.ok(bothProj.guard);
  assert.equal(bothProj.guard.scope, 'proj');
  assert.deepEqual(findGuard(gs, 'one', 'proj'), { error: 'unknown' });
});

const SAMPLE = [
  rec('g', 'run'), rec('g', 'run'), rec('g', 'run'),
  rec('g', 'fire'), rec('g', 'fire'), rec('g', 'fire'),
  rec('g', 'error'),
  rec('other', 'run'), rec('other', 'fire'),
];

test('tally: counts each kind, last is the newest fire ts', async () => {
  const b = bank();
  await putSignals(b, 'p', SAMPLE.slice(0, 4), { now: at(1) });
  await putSignals(b, 'p', SAMPLE.slice(4, 6), { now: at(5) });
  await putSignals(b, 'p', SAMPLE.slice(6), { now: at(9) });
  await putSignals(b, 'p', [rec('g', 'run')], { now: at(20) });
  const t = tally(readSignals(b), 'g');
  assert.deepEqual({ ...t, last: undefined }, { runs: 4, fires: 3, errors: 1, last: undefined });
  assert.equal(t.last, at(5).toISOString());
});

test('tally: empty, malformed and foreign records are skipped, zero counts and last \'\'', () => {
  const zero = { runs: 0, fires: 0, errors: 0, last: '' };
  assert.deepEqual(tally([], 'g'), zero);
  assert.deepEqual(tally([null, 5, 'x', {}, { guard: 'g' }], 'g'), zero);
  assert.deepEqual(tally([rec('other', 'run')], 'g'), zero);
});

test('tally: old cap, pending and delivered records are skipped, not counted', () => {
  const old = [rec('g', 'run'), rec('g', 'cap'), rec('g', 'pending'), rec('g', 'delivered')];
  assert.deepEqual(tally(old, 'g'), { runs: 1, fires: 0, errors: 0, last: '' });
});

test('tally: a version filter counts only that version', () => {
  const recs = [
    { ts: 't1', guard: 'g', version: 'v1', kind: 'run' },
    { ts: 't2', guard: 'g', version: 'v2', kind: 'run' },
    { ts: 't3', guard: 'g', version: 'v2', kind: 'fire' },
  ];
  assert.equal(tally(recs, 'g', 'v1').runs, 1);
  assert.equal(tally(recs, 'g', 'v1').fires, 0);
  assert.equal(tally(recs, 'g', 'v2').fires, 1);
  assert.equal(tally(recs, 'g').runs, 2);
});

test('byVersion: one row per version in first-seen order, missing version is ?', () => {
  const recs = [
    { ts: '2026-11-02T10:03:00Z', guard: 'g', version: 'v2', kind: 'run' },
    { ts: '2026-11-02T10:01:00Z', guard: 'g', version: 'v1', kind: 'run' },
    { ts: '2026-11-02T10:02:00Z', guard: 'g', kind: 'run' },
    { ts: '2026-11-02T10:04:00Z', guard: 'g', version: 'v1', kind: 'fire' },
    { ts: '2026-11-02T10:05:00Z', guard: 'other', version: 'v9', kind: 'run' },
  ];
  const rows = byVersion(recs, 'g');
  assert.deepEqual(rows.map(r => r.version), ['v1', '?', 'v2']);
  assert.equal(rows[0].runs, 1);
  assert.equal(rows[0].fires, 1);
  assert.equal(rows[1].runs, 1);
  assert.deepEqual(byVersion([], 'g'), []);
});

test('putGuard defaults use today() for created', () => {
  const b = bank();
  putGuard(b, 'global', 'd');
  const d = readGuards(b)[0];
  assert.ok(d.fm);
  assert.equal(d.fm.created, today());
});

test('eventsOf, tally, byVersion edge cases: empty event, non-string ts, and out-of-order/tie-break sorting', () => {
  assert.deepEqual(eventsOf({ event: '' }), []);
  assert.equal(tally([{ guard: 'g', version: 'v1', kind: 'fire', ts: 123 }], 'g').last, '');
  const recs = [
    { guard: 'g', version: 'v2', kind: 'run', ts: '2026-11-02T10:05:00Z' },
    { guard: 'g', version: 'v3', kind: 'run', ts: '2026-11-02T10:00:00Z' },
    { guard: 'g', version: 'v1', kind: 'run', ts: '2026-11-02T10:00:00Z' },
    { guard: 'g', version: 'v0', kind: 'run', ts: 999 },
  ];
  assert.deepEqual(byVersion(recs, 'g').map(x => x.version), ['v0', 'v1', 'v3', 'v2']);
});

test('byVersion: equal ts tie-breaks by version, not by insertion order', () => {
  const recs = [
    { guard: 'g', version: 'a0000000', kind: 'run', ts: '2026-11-02T10:00:00Z' },
    { guard: 'g', version: 'b0000000', kind: 'run', ts: '2026-11-02T10:00:00Z' },
  ];
  assert.deepEqual(byVersion(recs, 'g').map(x => x.version), ['a0000000', 'b0000000']);
});
