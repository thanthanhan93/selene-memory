import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import {
  INCIDENT_VERSION,
  INCIDENT_KINDS,
  INCIDENT_CAUSES,
  incidentsPath,
  compareEventToRejection,
  classifyCorrectionIncident,
  recordCorrectionIncident,
  readIncidents,
  summarizeIncidents,
} from './learn-incidents.mjs';

function makeBank() {
  const bank = join(tmp('learn-incidents-'), 'bank');
  mkdirSync(bank, { recursive: true });
  return bank;
}

const ACCEPTED_HISTORY = {
  ruleRevision: '2026-12-20#1',
  scope: 'group:alpha',
  effectiveAt: '2026-12-20T09:00:00.000Z',
  priorDecision: { day: '2026-12-20', number: 1, status: 'accepted', at: '2026-12-20T09:00:00.000Z' },
};

test('compareEventToRejection compares strict ISO timestamps without substituting ingestion time', () => {
  assert.equal(compareEventToRejection('2026-12-23T00:00:00.000Z', '2026-12-22T10:00:00.000Z'), 'after');
  assert.equal(compareEventToRejection('2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z'), 'before_or_equal');
  assert.equal(compareEventToRejection('2026-12-21T00:00:00.000Z', '2026-12-22T10:00:00.000Z'), 'before_or_equal');
  assert.equal(compareEventToRejection('', '2026-12-22T10:00:00.000Z'), 'unknown');
  assert.equal(compareEventToRejection(null, '2026-12-22T10:00:00.000Z'), 'unknown');
  assert.equal(compareEventToRejection('not-a-date', '2026-12-22T10:00:00.000Z'), 'unknown');
  assert.equal(compareEventToRejection('2026-12-23T00:00:00.000Z', undefined), 'unknown');
});

test('classifyCorrectionIncident accepts only corrections after effectiveAt on accepted lessons', () => {
  assert.equal(INCIDENT_VERSION, 1);
  assert.ok(INCIDENT_KINDS.includes('correction'));
  assert.ok(INCIDENT_CAUSES.includes('violation'));

  const base = {
    lessonKey: 'groups/alpha/guide.md\0run unit tests before push',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s1:ev1',
    evidenceRef: 'ev:1111111111111111',
    eventAt: '2026-12-21T00:00:00.000Z',
    kind: 'correction',
    cause: 'violation',
    history: ACCEPTED_HISTORY,
    recordedAt: '2026-12-25T12:00:00.000Z',
  };

  const violation = classifyCorrectionIncident(base);
  assert.equal(violation.eligible, true);
  assert.equal(violation.record.violationConfirmed, true);
  assert.equal(violation.record.cause, 'violation');
  assert.equal(violation.record.ruleRevision, '2026-12-20#1');
  assert.equal(violation.record.recordedAt, '2026-12-25T12:00:00.000Z');
  assert.equal('msg' in violation.record, false);
  assert.equal('ownerWords' in violation.record, false);

  const unknownCause = classifyCorrectionIncident({ ...base, cause: 'unknown', sourceId: 'claude:s2:ev2' });
  assert.equal(unknownCause.eligible, true);
  assert.equal(unknownCause.record.violationConfirmed, false);
  assert.equal(unknownCause.record.cause, 'unknown');
  assert.notEqual(unknownCause.record.incidentKey, violation.record.incidentKey);

  assert.equal(classifyCorrectionIncident({ ...base, kind: 'reminder' }).eligible, false);
  assert.equal(classifyCorrectionIncident({ ...base, kind: 'ambiguous' }).eligible, false);
  assert.equal(classifyCorrectionIncident({ ...base, kind: 'other' }).eligible, false);
  assert.equal(classifyCorrectionIncident({ ...base, eventAt: '2026-12-20T09:00:00.000Z' }).eligible, false);
  assert.equal(classifyCorrectionIncident({ ...base, eventAt: '2026-12-19T00:00:00.000Z' }).eligible, false);
  assert.equal(classifyCorrectionIncident({ ...base, eventAt: 'invalid' }).eligible, false);
  assert.equal(classifyCorrectionIncident({
    ...base,
    history: { ...ACCEPTED_HISTORY, priorDecision: { status: 'rejected', at: '2026-12-20T09:00:00.000Z' } },
  }).eligible, false);
  assert.equal(classifyCorrectionIncident({
    ...base,
    history: { ruleRevision: 'unknown', scope: 'unknown', effectiveAt: 'unknown', priorDecision: null },
  }).eligible, false);
});

test('recordCorrectionIncident writes private 0700/0600 store and deduplicates replayed incidents', () => {
  const bank = makeBank();
  const c1 = classifyCorrectionIncident({
    lessonKey: 'groups/alpha/guide.md\0run unit tests before push',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s1:ev1',
    eventAt: '2026-12-21T00:00:00.000Z',
    kind: 'correction',
    cause: 'violation',
    history: ACCEPTED_HISTORY,
  });
  const c2 = classifyCorrectionIncident({
    lessonKey: 'groups/alpha/guide.md\0run unit tests before push',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s2:ev2',
    eventAt: '2026-12-22T00:00:00.000Z',
    kind: 'correction',
    cause: 'unknown',
    history: ACCEPTED_HISTORY,
  });
  assert.equal(c1.eligible, true);
  assert.equal(c2.eligible, true);

  const first = recordCorrectionIncident(bank, c1.record);
  assert.equal(first.recorded, true);
  assert.equal(first.duplicate, false);

  const replay = recordCorrectionIncident(bank, c1.record);
  assert.equal(replay.recorded, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.incidentKey, c1.record.incidentKey);

  const second = recordCorrectionIncident(bank, c2.record);
  assert.equal(second.recorded, true);

  const file = incidentsPath(bank);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const parent = file.replace(/\/incidents\.jsonl$/, '');
  assert.equal(statSync(parent).mode & 0o777, 0o700);

  const all = readIncidents(bank);
  assert.equal(all.length, 2);
  const filtered = readIncidents(bank, { sinceMs: Date.parse('2026-12-22T00:00:00.000Z') });
  assert.equal(filtered.length, 1);

  const summary = summarizeIncidents(all);
  assert.equal(summary.corrections, 2);
  assert.equal(summary.confirmedViolations, 1);
  assert.equal(summary.unresolvedCauses, 1);
  assert.equal(summary.byLesson['groups/alpha/guide.md\0run unit tests before push'].corrections, 2);
  assert.equal(summary.byLesson['groups/alpha/guide.md\0run unit tests before push'].latestEventAt, '2026-12-22T00:00:00.000Z');
});
