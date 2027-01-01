import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../../testkit.ts';
import { recordProposalsWithRefs } from '../../entity/learn-proposals.ts';
import { applyDecisionsBatch } from '../../entity/learn-decisions.ts';
import { classifyCorrectionIncident, recordCorrectionIncident } from '../../entity/learn-incidents.ts';
import { updateEventGroupState } from '../../entity/owner-events.ts';
import { LEARN_RECEIPT_VERSION, writeReceipt } from '../../entity/learn-receipt.ts';
import { buildLearnReport, runReport } from './report.ts';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');

test('buildLearnReport computes proposal counts, oldest pending age, errorStatus, and improvement denominators', () => {
  const proposals = [
    {
      day: '2026-12-20',
      number: 1,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Old waiting' }],
      decision: { status: 'waiting', at: '2026-12-20T12:00:00.000Z' },
    },
    {
      day: '2026-12-24',
      number: 1,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Accepted' }],
      decision: { status: 'accepted', at: '2026-12-24T12:00:00.000Z' },
    },
    {
      day: '2026-12-24',
      number: 2,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Rejected' }],
      decision: { status: 'rejected', at: '2026-12-24T13:00:00.000Z' },
    },
    {
      day: '2026-12-24',
      number: 3,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Failed' }],
      decision: { status: 'failed', at: '2026-12-24T14:00:00.000Z' },
    },
  ];

  const rNoOpps = buildLearnReport({ proposals, incidents: [], nowMs: NOW });
  assert.equal(rNoOpps.proposals.waitingCount, 1);
  assert.equal(rNoOpps.proposals.decidedCount, 3);
  assert.equal(rNoOpps.proposals.acceptedCount, 1);
  assert.equal(rNoOpps.proposals.rejectedCount, 1);
  assert.equal(rNoOpps.proposals.failedCount, 1);
  assert.equal(rNoOpps.proposals.oldestPendingAt, '2026-12-20T12:00:00.000Z');
  assert.equal(rNoOpps.proposals.oldestPendingAgeDays, 5);
  assert.equal(rNoOpps.errorStatus, 'no_opportunities');
  assert.deepEqual(rNoOpps.improvement, { comparable: false, status: 'insufficient_denominator', delta: null });

  const rNoErrors = buildLearnReport({ proposals, incidents: [], opportunities: 10, nowMs: NOW });
  assert.equal(rNoErrors.errorStatus, 'no_observed_errors');
  assert.deepEqual(rNoErrors.improvement, { comparable: false, status: 'insufficient_denominator', delta: null });

  const incidents = [{
    lessonKey: 'k1',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    kind: 'correction',
    violationConfirmed: true,
    eventAt: '2026-12-25T10:00:00.000Z',
  }];
  const rObserved = buildLearnReport({
    proposals,
    incidents,
    opportunities: 10,
    baseline: { opportunities: 10, confirmedViolations: 2 },
    nowMs: NOW,
  });
  assert.equal(rObserved.errorStatus, 'errors_observed');
  assert.equal(rObserved.improvement.comparable, true);
  assert.equal(rObserved.improvement.status, 'compared');
  assert.equal(rObserved.improvement.delta, -0.1);
});

test('runReport reads bank stores, covers sources, and emits no raw owner words or replies', () => {
  const bank = join(tmp('group-report-'), 'bank');
  mkdirSync(bank, { recursive: true });
  const canary = 'SECRET_OWNER_PHRASE_XYZ';

  recordProposalsWithRefs('2026-12-20', [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Check setting.',
    ownerWords: canary,
    agentReply: 'PRIVATE_REPLY_XYZ',
  }], { bank, now: '2026-12-20T09:00:00.000Z' });
  applyDecisionsBatch('2026-12-20', { numbers: [1], status: 'accepted', at: '2026-12-20T10:00:00.000Z' }, { bank });

  const inc = classifyCorrectionIncident({
    lessonKey: 'groups/alpha/guide.md\0check setting',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s1:ev1',
    eventAt: '2026-12-21T09:00:00.000Z',
    kind: 'correction',
    cause: 'unknown',
    history: {
      ruleRevision: '2026-12-20#1',
      scope: 'group:alpha',
      effectiveAt: '2026-12-20T10:00:00.000Z',
      priorDecision: { status: 'accepted', at: '2026-12-20T10:00:00.000Z' },
    },
  });
  assert.equal(inc.eligible, true);
  recordCorrectionIncident(bank, inc.record);

  updateEventGroupState(bank, 'claude:s1:ev1', { group: 'alpha', state: 'applied', at: '2026-12-21T09:00:00.000Z' });
  updateEventGroupState(bank, 'opencode:s2:ev2', { group: 'alpha', state: 'scanned', at: '2026-12-22T09:00:00.000Z' });
  updateEventGroupState(bank, 'agy:s3:ev3', { group: 'alpha', state: 'scanned', at: '2026-12-23T09:00:00.000Z' });
  updateEventGroupState(bank, 'inbox:alpha:i1', { group: 'alpha', state: 'applied', at: '2026-12-24T09:00:00.000Z' });

  writeReceipt({
    version: LEARN_RECEIPT_VERSION,
    date: '2026-12-25',
    runId: 'run1',
    startedAt: '2026-12-25T11:59:00.000Z',
    finishedAt: '2026-12-25T12:00:00.000Z',
    ok: true,
    groups: [{ group: 'alpha', status: 'empty', created: [], updated: [], previouslyCommitted: [], errors: [] }],
  }, bank);

  const output: string[] = [];
  const code = runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z', '--json'], {
    bank,
    out: s => output.push(s),
  });
  assert.equal(code, 0);
  const raw = output.join('\n');
  assert.equal(raw.includes(canary), false);
  assert.equal(raw.includes('PRIVATE_REPLY_XYZ'), false);

  const parsed = JSON.parse(raw);
  assert.equal(parsed.group, 'alpha');
  assert.equal(parsed.proposals.acceptedCount, 1);
  assert.equal(parsed.incidents.corrections, 1);
  assert.equal(parsed.incidents.unresolvedCauses, 1);
  assert.deepEqual(parsed.sourceCoverage, {
    sources: { claude: 1, opencode: 1, agy: 1, inbox: 1 },
    eventsSeen: 4,
    receiptsCount: 1,
  });

  const textOut: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z'], { bank, out: s => textOut.push(s) }), 0);
  assert.equal(textOut.join('\n').includes(canary), false);
  assert.match(textOut.join('\n'), /Error status: no_opportunities/);
});

test('an unclear repeat cause is recorded as unknown and counted apart from confirmed violations', () => {
  const base = {
    lessonKey: 'groups/alpha/guide.md\0check setting',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s1:ev1',
    eventAt: '2026-12-21T09:00:00.000Z',
    kind: 'correction',
    history: {
      ruleRevision: '2026-12-20#1',
      scope: 'group:alpha',
      effectiveAt: '2026-12-20T10:00:00.000Z',
      priorDecision: { status: 'accepted', at: '2026-12-20T10:00:00.000Z' },
    },
  };
  const unclear = classifyCorrectionIncident({ ...base, cause: 'unclear' });
  assert.equal(unclear.eligible, true);
  assert.ok(unclear.eligible);
  assert.equal(unclear.record.cause, 'unknown');
  assert.equal(unclear.record.violationConfirmed, false);
  const rUnclear = buildLearnReport({ incidents: [unclear.record], opportunities: 3, nowMs: NOW });
  assert.equal(rUnclear.incidents.corrections, 1);
  assert.equal(rUnclear.incidents.unresolvedCauses, 1);
  assert.equal(rUnclear.incidents.confirmedViolations, 0);
  assert.equal(rUnclear.errorStatus, 'errors_observed');

  const violation = classifyCorrectionIncident({ ...base, cause: 'violation' });
  assert.equal(violation.eligible, true);
  assert.ok(violation.eligible);
  assert.equal(violation.record.cause, 'violation');
  assert.equal(violation.record.violationConfirmed, true);
  const rViolation = buildLearnReport({ incidents: [violation.record], opportunities: 3, nowMs: NOW });
  assert.equal(rViolation.incidents.corrections, 1);
  assert.equal(rViolation.incidents.unresolvedCauses, 0);
  assert.equal(rViolation.incidents.confirmedViolations, 1);
});

test('runReport counts repeat opportunities from events-state and shows not measured when nothing was checked', () => {
  const bank = join(tmp('group-report-opps-'), 'bank');
  mkdirSync(bank, { recursive: true });
  updateEventGroupState(bank, 'claude:s1:ev1', { group: 'alpha', state: 'applied', at: '2026-12-24T09:00:00.000Z', eventAt: '2026-12-24T09:00:00.000Z', repeatChecked: true });
  updateEventGroupState(bank, 'opencode:s2:ev2', { group: 'alpha', state: 'applied', at: '2026-12-24T10:00:00.000Z' });
  updateEventGroupState(bank, 'claude:s3:ev3', { group: 'beta', state: 'applied', at: '2026-12-24T11:00:00.000Z', eventAt: '2026-12-24T11:00:00.000Z', repeatChecked: true });

  const jsonOut: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z', '--json'], { bank, out: s => jsonOut.push(s) }), 0);
  const parsed = JSON.parse(jsonOut.join('\n'));
  assert.equal(parsed.incidents.opportunities, 1);
  assert.equal(parsed.incidents.measured, true);
  assert.equal(parsed.errorStatus, 'no_observed_errors');

  const measuredText: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z'], { bank, out: s => measuredText.push(s) }), 0);
  assert.equal(measuredText.join('\n').includes('not measured'), false);

  const windowed: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--since', '2026-12-25T00:00:00.000Z', '--now', '2026-12-25T12:00:00.000Z', '--json'], { bank, out: s => windowed.push(s) }), 0);
  const outOfWindow = JSON.parse(windowed.join('\n'));
  assert.equal(outOfWindow.incidents.opportunities, 0);
  assert.equal(outOfWindow.incidents.measured, false);
  assert.equal(outOfWindow.errorStatus, 'no_opportunities');

  const unmeasuredText: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--since', '2026-12-25T00:00:00.000Z', '--now', '2026-12-25T12:00:00.000Z'], { bank, out: s => unmeasuredText.push(s) }), 0);
  assert.match(unmeasuredText.join('\n'), /not measured/);
  assert.equal(unmeasuredText.join('\n').includes('corrections=0'), false);
});

test('runReport text output keeps existing incident counts visible when opportunities is 0', () => {
  const bank = join(tmp('group-report-unmeasured-incidents-'), 'bank');
  mkdirSync(bank, { recursive: true });
  recordCorrectionIncident(bank, {
    incidentKey: 'inc-1',
    lessonKey: 'k1',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    sourceId: 'claude:s1:ev1',
    eventAt: '2026-12-24T09:00:00.000Z',
    kind: 'correction',
    cause: 'unknown',
    eligible: true,
    recordedAt: '2026-12-24T10:00:00.000Z',
  });
  const textOut: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z'], { bank, out: s => textOut.push(s) }), 0);
  const text = textOut.join('\n');
  assert.match(text, /corrections=1/);
  assert.match(text, /unresolvedCauses=1/);
  assert.match(text, /not measured/);
});

test('runReport windows repeat opportunities by event time, not processing time', () => {
  const bank = join(tmp('group-report-opps-time-'), 'bank');
  mkdirSync(bank, { recursive: true });
  updateEventGroupState(bank, 'claude:s1:ev1', { group: 'alpha', state: 'applied', at: '2026-12-20T09:00:00.000Z', eventAt: '2026-12-25T09:00:00.000Z', repeatChecked: true });
  updateEventGroupState(bank, 'claude:s2:ev2', { group: 'alpha', state: 'applied', at: '2026-12-26T09:00:00.000Z', eventAt: '2026-12-24T09:00:00.000Z', repeatChecked: true });

  const windowed: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--since', '2026-12-25T00:00:00.000Z', '--now', '2026-12-25T12:00:00.000Z', '--json'], { bank, out: s => windowed.push(s) }), 0);
  assert.equal(JSON.parse(windowed.join('\n')).incidents.opportunities, 1);

  const all: string[] = [];
  assert.equal(runReport(['--group', 'alpha', '--now', '2026-12-25T12:00:00.000Z', '--json'], { bank, out: s => all.push(s) }), 0);
  assert.equal(JSON.parse(all.join('\n')).incidents.opportunities, 2);
});

test('buildLearnReport does not mix confirmedViolations with corrections, filters global sourceCoverage, and separates created/decided windows', () => {
  const sinceMs = Date.parse('2026-12-23T00:00:00.000Z');
  const proposals = [
    {
      day: '2026-12-20',
      createdAt: '2026-12-20T10:00:00.000Z',
      number: 1,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- Old created, recently accepted' }],
      decision: { status: 'accepted', at: '2026-12-24T10:00:00.000Z' },
    },
    {
      day: '2026-12-24',
      createdAt: '2026-12-24T10:00:00.000Z',
      number: 1,
      targets: [{ group: 'alpha', target: 'groups/alpha/guide.md', text: '- New waiting' }],
      decision: { status: 'waiting', at: '2026-12-24T10:00:00.000Z' },
    },
  ];
  const incidents = [{
    lessonKey: 'k1',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    kind: 'correction',
    violationConfirmed: false,
    eventAt: '2026-12-24T11:00:00.000Z',
  }];
  const eventsState = {
    events: {
      'claude:old:1': { groups: { alpha: { at: '2026-12-20T09:00:00.000Z' } } },
      'opencode:in:2': { groups: { beta: { at: '2026-12-24T09:00:00.000Z' } } },
      'agy:notime:3': { groups: { gamma: {} } },
    },
  };
  const r = buildLearnReport({
    proposals,
    incidents,
    eventsState,
    sinceMs,
    nowMs: NOW,
    opportunities: 10,
    baseline: { opportunities: 10, confirmedViolations: 1 },
  });

  assert.equal(r.improvement.comparable, true);
  assert.equal(r.improvement.delta, -0.1);

  assert.deepEqual(r.sourceCoverage.sources, { claude: 0, opencode: 1, agy: 1, inbox: 0 });
  assert.equal(r.sourceCoverage.eventsSeen, 2);

  assert.equal(r.proposals.newCount, 1);
  assert.equal(r.proposals.waitingCount, 1);
  assert.equal(r.proposals.decidedCount, 1);
  assert.equal(r.proposals.acceptedCount, 1);
});
