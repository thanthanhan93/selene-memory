import test from 'node:test';
import assert from 'node:assert/strict';
import * as lint from './guard-lint.ts';
import { guardProblems, folderProblems } from './guard-lint.ts';
import { today } from '../infra/time.ts';

const R = 'guards/global/no-force-push';
const ok = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'no-force-push', behaviour: 'no force push', fact: 'push command', source: 'user order', created: today(), event: 'before-tool', effect: 'block', 'match-command': 'git push .*--force', ...o });
const P = (fm: Record<string, unknown> | null, body = 'Do not force push.\n', hasCheck = false) => guardProblems(R, fm, body, hasCheck);
const noMatch = (o: Record<string, unknown> = {}) => { const fm = ok(o); delete fm['match-command']; return fm; };

test('guardProblems: a complete block guard has no bad and no warn', () => {
  assert.deepEqual(P(ok()), { bad: [], warn: [] });
});

test('guardProblems: no frontmatter is one problem and nothing else', () => {
  assert.deepEqual(P(null), { bad: [`${R}: missing frontmatter`], warn: [] });
});

test('guardProblems: each missing field is named in table order', () => {
  const fields = ['id', 'behaviour', 'fact', 'source', 'created', 'event', 'effect'];
  assert.deepEqual(P({}).bad.slice(0, 7), fields.map(f => `${R}: missing frontmatter field '${f}'`));
});

test('guardProblems: id must equal the folder name, be a slug and fit the length cap', () => {
  assert.deepEqual(P(ok({ id: 'other' })).bad, [`${R}: id 'other' must equal the folder name 'no-force-push'`]);
  const up = 'guards/global/No_Force';
  assert.deepEqual(guardProblems(up, ok({ id: 'No_Force' }), 'x\n').bad, [`${up}: id 'No_Force' must be a slug (lowercase letters, digits, single hyphens)`]);
  const long = `guards/global/${'a'.repeat(61)}`;
  assert.deepEqual(guardProblems(long, ok({ id: 'a'.repeat(61) }), 'x\n').bad, [`${long}: id is longer than 60 characters`]);
});

test('guardProblems: created must be YYYY-MM-DD', () => {
  for (const created of ['02/11/2026', '2026-13-45x']) {
    assert.deepEqual(P(ok({ created })).bad, [`${R}: created '${created}' must be YYYY-MM-DD`]);
  }
});

test('guardProblems: unknown event and effect values are named', () => {
  assert.deepEqual(P(ok({ event: 'startup' })).bad, [`${R}: unknown event 'startup'`]);
  assert.deepEqual(P(ok({ effect: 'explode' })).bad, [`${R}: unknown effect 'explode'`]);
});

test('guardProblems: empty event or effect list is a problem', () => {
  assert.deepEqual(P(ok({ event: [] })).bad, [`${R}: event list is empty`]);
  assert.deepEqual(P(ok({ effect: [] })).bad, [`${R}: effect list is empty`]);
});

test('guardProblems: event and effect lists are accepted', () => {
  const r = P(ok({ event: ['before-tool'], effect: ['block'] }), 'x\n', true);
  assert.deepEqual(r.bad, []);
});

test('guardProblems: neither match nor check.ts is rejected, either one alone passes', () => {
  assert.deepEqual(P(noMatch()).bad, [`${R}: neither a match key nor check.ts`]);
  assert.deepEqual(P(noMatch(), 'x\n', true).bad, []);
  assert.deepEqual(P(noMatch({ 'match-path': 'src/**/*.ts' })).bad, []);
});

test('guardProblems: match-command and match-content must compile', () => {
  assert.deepEqual(P(ok({ 'match-command': '(' })).bad, [`${R}: match-command is not a valid regex`]);
  assert.deepEqual(P(ok({ 'match-content': '[a-' })).bad, [`${R}: match-content is not a valid regex`]);
  assert.deepEqual(P(ok({ 'match-command': 'say "x"', 'match-content': 'é"x"' })).bad, []);
});

test('guardProblems: a key starting match that is not a match key is rejected', () => {
  assert.deepEqual(P(ok({ match: 'x' })).bad, [`${R}: unknown match key 'match'`]);
  assert.deepEqual(P(ok({ 'match-foo': 'x' })).bad, [`${R}: unknown match key 'match-foo'`]);
});

test('guardProblems: a leftover cli key is a warning, not an error', () => {
  const r = P(ok({ cli: 'claude' }));
  assert.deepEqual(r.bad, []);
  assert.deepEqual(r.warn, [`${R}: cli is ignored: one declaration runs on every CLI`]);
});

test('guardProblems: ask, rewrite, snapshot, fix, continue and replace are unknown effects', () => {
  for (const effect of ['ask', 'rewrite', 'snapshot', 'fix', 'continue', 'replace'])
    assert.deepEqual(P(ok({ effect })).bad, [`${R}: unknown effect '${effect}'`]);
});

test('guardProblems: a pair outside CELLS is bad (before-tool inject, after-tool block, pre-compact inject, subagent-start block)', () => {
  for (const [event, effect] of [['before-tool', 'inject'], ['after-tool', 'block'], ['pre-compact', 'inject'], ['subagent-start', 'block']])
    assert.deepEqual(P(ok({ event, effect })).bad, [`${R}: ${event} ${effect} is not a routed cell`]);
});

test('guardProblems: every routed CELLS pair is accepted with no warn', () => {
  for (const [event, effect] of [['prompt-submit', 'block'], ['prompt-submit', 'inject'], ['before-tool', 'block'], ['after-tool', 'inject'], ['subagent-start', 'inject']])
    assert.deepEqual(P(ok({ event, effect })), { bad: [], warn: [] });
});

test('guardProblems: more than one effect is bad even when each pair is a cell', () => {
  assert.deepEqual(P(ok({ event: 'prompt-submit', effect: ['block', 'inject'] })).bad, [`${R}: more than one effect (block, inject); a guard has exactly one`]);
});

test('guardProblems: body over 2000 chars is bad, 2000 passes', () => {
  assert.deepEqual(P(ok(), 'x'.repeat(2000)).bad, []);
  assert.deepEqual(P(ok(), 'x'.repeat(2001)).bad, [`${R}: message body is over 2000 characters`]);
});

test('guardProblems: parent and false-positive are not read', () => {
  assert.deepEqual(P(ok({ parent: 'bug', 'false-positive': 'rare' })), { bad: [], warn: [] });
});

test('guardProblems: empty or blank message is a problem', () => {
  for (const body of ['', '  \n']) {
    assert.deepEqual(P(ok(), body).bad, [`${R}: message body is empty`]);
  }
});

test('guardProblems: message with quotes, newlines and unicode is accepted', () => {
  assert.deepEqual(P(ok(), 'Say "no" - don\'t.\n\nÀ é ü 日本\n'), { bad: [], warn: [] });
});

test('guardProblems: problem order is stable', () => {
  const r = P(noMatch({ created: 'x' }), '');
  assert.deepEqual(r.bad, [
    `${R}: created 'x' must be YYYY-MM-DD`,
    `${R}: neither a match key nor check.ts`,
    `${R}: message body is empty`,
  ]);
});


test('witnessProblem: list witness refuses if any line is CORRECTS', () => {
  const badList = ['user order: x', 'Lessons: CORRECTS y'];
  assert.equal(lint.witnessProblem(badList), 'a CORRECTS line is not a witness');
});

test('witnessProblem: list witness accepts if at least one valid witness and no CORRECTS', () => {
  const goodList = ['user order: x', 'Lessons: some context note without quote'];
  assert.equal(lint.witnessProblem(goodList), '');
  const goodLessons = ['Lessons: "user quote here"', 'context line'];
  assert.equal(lint.witnessProblem(goodLessons), '');
});

test('witnessProblem: orders and quoted lessons are witnesses, the rest are not', () => {
  for (const s of ['', 'n/a', 'CORRECTS: "x"', 'Lessons: no quote here', 'Failures: CORRECTS "x"', undefined]) assert.notEqual(lint.witnessProblem(s), '', String(s));
  for (const s of ['user order', 'User order: "x"', 'Lessons: user said "run tests first"', 'Failures: user: “curly quote”', ['Lessons:', '"q"']]) assert.equal(lint.witnessProblem(s), '', String(s));
});

test('guardProblems: a source that is not a witness is bad, a user order passes', () => {
  assert.deepEqual(P(ok({ source: 'n/a' })).bad, [`${R}: source is not a witness (source must be a user order or a Lessons:/Failures: line with a user quote)`]);
  assert.deepEqual(P(ok({ source: 'user order' })).bad, []);
  assert.deepEqual(P(ok({ source: ['CORRECTS: "x"'] })).bad, [`${R}: source is not a witness (a CORRECTS line is not a witness)`]);
});
test('guardProblems: a missing source is the field error only, no witness line', () => {
  const fm = ok(); delete fm.source;
  assert.deepEqual(P(fm).bad, [`${R}: missing frontmatter field 'source'`]);
});
test('guardProblems: pre-compact block warns as unrouted on opencode and agy, exit-safe (no bad)', () => {
  assert.deepEqual(P(ok({ event: 'pre-compact', effect: 'block' })), { bad: [], warn: [`${R}: pre-compact block is not routed on opencode`, `${R}: pre-compact block is not routed on agy`] });
});
test('guardProblems: a guard on a routed cell has no warn; event list with pre-compact warns once', () => {
  assert.deepEqual(P(ok({ event: 'prompt-submit', effect: 'block' })).warn, []);
  assert.deepEqual(P(ok({ event: ['prompt-submit', 'pre-compact'], effect: 'block' })).warn, [`${R}: pre-compact block is not routed on opencode`, `${R}: pre-compact block is not routed on agy`]);
});

test('folderProblems: an id in two scopes is named at each in-scope site', () => {
  const gs = [{ id: 'a', scope: 'global' }, { id: 'a', scope: 'p' }, { id: 'b', scope: 'global' }, { id: 'a', scope: 'q' }];
  assert.deepEqual(folderProblems(gs, [], ['global', 'p']), [
    'guards/global/a: id also used by guards/p/a, guards/q/a; an id is unique across scopes',
    'guards/p/a: id also used by guards/global/a, guards/q/a; an id is unique across scopes',
  ]);
});

test('folderProblems: a folder with no GUARD.md is a problem in scope only', () => {
  assert.deepEqual(folderProblems([], [{ id: 'x', scope: 'global' }, { id: 'y', scope: 'q' }], ['global']), ['guards/global/x: no GUARD.md; the dispatcher cannot read this guard folder']);
});

test('guardProblems: list/witness edge cases, 60-char id boundary, missing body, and default hasCheck', () => {
  assert.deepEqual(guardProblems(R, noMatch(), 'x\n').bad, [`${R}: neither a match key nor check.ts`]);
  assert.deepEqual(P(ok({ event: null })).bad, [`${R}: missing frontmatter field 'event'`]);
  assert.deepEqual(P(ok({ source: '' })).bad, [`${R}: missing frontmatter field 'source'`]);
  const maxId = 'a'.repeat(60);
  assert.deepEqual(guardProblems(`guards/global/${maxId}`, ok({ id: maxId }), 'x\n').bad, []);
  assert.deepEqual(guardProblems(R, ok(), undefined).bad, [`${R}: message body is empty`]);

  assert.equal(lint.witnessProblem([]), 'source is empty');
  assert.equal(lint.witnessProblem(['  ', '']), 'source is empty');
  assert.equal(lint.witnessProblem([null]), 'source is empty');
  assert.equal(lint.witnessProblem(undefined), 'source is empty');
  assert.equal(lint.witnessProblem('  '), 'source is empty');
  assert.equal(lint.witnessProblem('CORRECTS: x'), 'a CORRECTS line is not a witness');
  assert.equal(lint.witnessProblem(['foo', 'user order: x']), '');
  assert.equal(lint.witnessProblem(['foo', 'Lessons: "q"']), '');
  assert.notEqual(lint.witnessProblem(['foo', 'Lessons: no quote']), '');
});

test('guardProblems: an empty event value is a missing field, not an unknown event', () => {
  assert.deepEqual(P(ok({ event: '' })).bad, [`${R}: missing frontmatter field 'event'`]);
});

test('guardProblems: check.mjs in the guard folder is bad, with or without check.ts', () => {
  const msg = `${R}: check.mjs is not supported; migrate it to check.ts`;
  assert.deepEqual(guardProblems(R, ok(), 'x\n', false, true).bad, [msg]);
  assert.deepEqual(guardProblems(R, ok(), 'x\n', true, true).bad, [msg]);
  assert.deepEqual(guardProblems(R, ok(), 'x\n', true, false).bad, []);
});
