import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.ts';
import {
  OWNER_EVENT_VERSION,
  buildOwnerEvent,
  evRefFor,
  readEvidence,
  readEventsState,
  storeEvidence,
  updateEventGroupState,
  writeEventsState,
} from './owner-events.ts';

test('buildOwnerEvent creates versioned contract with deterministic sourceId and evidenceRef', () => {
  const ev = buildOwnerEvent({
    source: 'claude',
    sourceEventId: 'u-123',
    batchId: '1',
    provenance: 'owner',
    provenanceReason: 'human_origin',
    at: '2026-12-23T10:00:00.000Z',
    session: 'ses-1',
    repo: '/repo/a',
    groups: ['beta', 'alpha', 'alpha'],
    hasReply: true,
    groupState: { alpha: 'pending' },
  });
  assert.equal(ev.version, OWNER_EVENT_VERSION);
  assert.equal(ev.sourceId, 'claude:ses-1:u-123');
  assert.equal(ev.source, 'claude');
  assert.equal(ev.sourceEventId, 'u-123');
  assert.equal(ev.batchId, '1');
  assert.equal(ev.provenance, 'owner');
  assert.equal(ev.provenanceReason, 'human_origin');
  assert.equal(ev.at, '2026-12-23T10:00:00.000Z');
  assert.equal(ev.session, 'ses-1');
  assert.equal(ev.repo, '/repo/a');
  assert.deepEqual(ev.groups, ['alpha', 'beta']);
  assert.match(ev.evidenceRef, /^ev:[0-9a-f]{16}$/);
  assert.equal(ev.evidenceRef, evRefFor(ev.sourceId));
  assert.equal(ev.hasReply, true);
  assert.deepEqual(ev.groupState, { alpha: 'pending' });
});

test('buildOwnerEvent keeps null timestamp, session and repo when unknown', () => {
  const ev = buildOwnerEvent({
    source: 'inbox',
    sourceEventId: 'inbox:1',
    batchId: 'i1',
    provenance: 'owner',
    provenanceReason: 'inbox_command',
  });
  assert.equal(ev.sourceId, 'inbox:unknown:inbox:1');
  assert.equal(ev.at, null);
  assert.equal(ev.session, null);
  assert.equal(ev.repo, null);
  assert.equal(ev.hasReply, false);
  assert.deepEqual(ev.groups, []);
});

test('storeEvidence writes gitignored mode 0600 payload under .cache/owner-evidence and readEvidence validates it', () => {
  const bank = tmp('owner-events-ev-');
  const sourceId = 'claude:ses-1:evt-1';
  const canary = 'CANARY_PRIVATE_OWNER_TEXT_9876';
  const ref = storeEvidence(bank, sourceId, {
    msg: canary,
    before: 'reply canary',
    repo: '/repo/a',
    session: 'ses-1',
    at: '2026-12-23T10:00:00.000Z',
    sourceEventId: 'evt-1',
    meta: { cli: 'claude', provenance: 'owner' },
  });
  assert.equal(ref, evRefFor(sourceId));
  assert.equal(readFileSync(join(bank, '.cache', '.gitignore'), 'utf8'), '*\n');
  const file = join(bank, '.cache', 'owner-evidence', `${ref.slice(3)}.json`);
  assert.equal(existsSync(file), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const loaded = readEvidence(bank, ref);
  assert.ok(loaded);
  assert.equal(loaded.version, OWNER_EVENT_VERSION);
  assert.equal(loaded.sourceId, sourceId);
  assert.equal(loaded.evidenceRef, ref);
  assert.equal(loaded.msg, canary);
  assert.equal(loaded.before, 'reply canary');
  assert.equal(readEvidence(bank, 'ev:invalid'), null);
  assert.equal(readEvidence(bank, 'ev:0000000000000000'), null);
});

test('events-state.json tracks per-group state transitions without storing private text', () => {
  const bank = tmp('owner-events-state-');
  const sourceId = 'claude:ses-1:evt-2';
  const ref = evRefFor(sourceId);
  const canary = 'CANARY_NEVER_IN_STATE_FILE_1234';
  storeEvidence(bank, sourceId, { msg: canary, before: 'reply text' });
  updateEventGroupState(bank, sourceId, { evidenceRef: ref, group: 'alpha', state: 'applied', at: '2026-12-23T10:00:00.000Z' });
  updateEventGroupState(bank, sourceId, { evidenceRef: ref, group: 'beta', state: 'failed', at: '2026-12-23T10:00:05.000Z', errorCode: 'run_failed' });
  const statePath = join(bank, '.cache', 'group-learn', 'events-state.json');
  const raw = readFileSync(statePath, 'utf8');
  assert.equal(raw.includes(canary), false);
  const state = readEventsState(bank);
  assert.equal(state.version, OWNER_EVENT_VERSION);
  assert.equal(state.events[sourceId].evidenceRef, ref);
  assert.equal(state.events[sourceId].groups.alpha.state, 'applied');
  assert.equal(state.events[sourceId].groups.beta.state, 'failed');
  assert.equal(state.events[sourceId].groups.beta.errorCode, 'run_failed');
  writeEventsState(bank, { version: OWNER_EVENT_VERSION, events: {} });
  assert.deepEqual(readEventsState(bank), { version: OWNER_EVENT_VERSION, events: {} });
});

test('updateEventGroupState preserves or sets repeatChecked and the event time on the group entry', () => {
  const bank = tmp('owner-events-checked-');
  const sourceId = 'claude:ses-1:evt-checked';
  updateEventGroupState(bank, sourceId, { group: 'alpha', state: 'applied', at: '2026-12-23T10:00:00.000Z', eventAt: '2026-12-22T08:00:00.000Z', repeatChecked: true });
  assert.equal(readEventsState(bank).events[sourceId].groups.alpha.repeatChecked, true);
  updateEventGroupState(bank, sourceId, { group: 'alpha', state: 'applied', at: '2026-12-23T10:00:05.000Z' });
  assert.equal(readEventsState(bank).events[sourceId].groups.alpha.repeatChecked, true);
  assert.equal(readEventsState(bank).events[sourceId].groups.alpha.eventAt, '2026-12-22T08:00:00.000Z');
  assert.equal(readEventsState(bank).events[sourceId].groups.alpha.at, '2026-12-23T10:00:05.000Z');

  updateEventGroupState(bank, 'claude:ses-1:evt-plain', { group: 'alpha', state: 'applied', at: '2026-12-23T10:00:00.000Z' });
  const plain = readEventsState(bank).events['claude:ses-1:evt-plain'].groups.alpha;
  assert.equal('repeatChecked' in plain, false);
  assert.equal('eventAt' in plain, false);
});

test('readEvidence and readEventsState log corrupt JSON errors without throwing', () => {
  const bank = tmp('owner-events-corrupt-');
  const ref = evRefFor('claude:ses-1:bad');
  const evDir = join(bank, '.cache', 'owner-evidence');
  const stateDir = join(bank, '.cache', 'group-learn');
  mkdirSync(evDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(evDir, `${ref.slice(3)}.json`), '{corrupt');
  writeFileSync(join(stateDir, 'events-state.json'), '{corrupt');

  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.equal(readEvidence(bank, ref), null);
    assert.deepEqual(readEventsState(bank), { version: OWNER_EVENT_VERSION, events: {} });
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 2);
  assert.match(errors[0], new RegExp(`^bank: owner evidence: ${ref}: `));
  assert.match(errors[1], /^bank: group learn: events-state .*events-state\.json: /);
});
