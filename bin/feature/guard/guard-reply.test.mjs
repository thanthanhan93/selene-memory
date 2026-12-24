import test from 'node:test';
import assert from 'node:assert/strict';
import { composeReply } from './guard-reply.mjs';

/** @param {string} id @param {string} effect @param {string} [message] @param {Record<string, unknown>} [extra] */
const f = (id, effect, message = 'm', extra = {}) => ({ id, effect, message, ...extra });
const MOMENTS = ['prompt-submit', 'before-tool', 'after-tool', 'pre-compact', 'subagent-start'];
/** @type {Record<string, string>} */
const EVENT = { 'prompt-submit': 'UserPromptSubmit', 'before-tool': 'PreToolUse', 'after-tool': 'PostToolUse', 'pre-compact': 'PreCompact', 'subagent-start': 'SubagentStart' };
/** @template T @param {T} o @returns {T} */
const deepFreeze = o => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

test('no fires and unknown moment give null reply and no errors', () => {
  assert.deepEqual(composeReply('before-tool', []), { reply: null, errors: [] });
  assert.deepEqual(composeReply('nope', [f('a', 'block')]), { reply: null, errors: [] });
  assert.deepEqual(composeReply('turn-end', [f('a', 'block')]), { reply: null, errors: [] });
});

test('before-tool block is a PreToolUse deny with reason', () => {
  assert.deepEqual(composeReply('before-tool', [f('a', 'block', 'no')]).reply,
    { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'a: no' } });
});

test('prompt-submit block: top-level decision block with id-prefixed reason', () => {
  assert.deepEqual(composeReply('prompt-submit', [f('a', 'block', 'stop')]).reply, { decision: 'block', reason: 'a: stop' });
});

test('inject alone: additionalContext with the id: message line under the moment\'s event', () => {
  for (const m of ['prompt-submit', 'after-tool']) {
    const { reply } = composeReply(m, [f('a', 'inject', 'x')]);
    const r = /** @type {{ hookSpecificOutput: { hookEventName: string, additionalContext: string } }} */ (reply);
    assert.equal(r.hookSpecificOutput.hookEventName, EVENT[m]);
    assert.equal(r.hookSpecificOutput.additionalContext, 'a: x');
    assert.ok(!('permissionDecision' in r.hookSpecificOutput));
  }
});

test('an unknown-effect fire at any moment composes no reply', () => {
  for (const m of MOMENTS) {
    assert.deepEqual(composeReply(m, [f('a', 'warn')]), { reply: null, errors: [] }, `warn at ${m}`);
  }
});

test('block beats inject, and all messages are joined block first', () => {
  const { reply } = composeReply('prompt-submit', [f('a', 'inject', 'I'), f('c', 'block', 'B')]);
  assert.deepEqual(reply, { decision: 'block', reason: 'c: B\na: I' });
});

test('pre-compact block: decision block with reason', () => {
  assert.deepEqual(composeReply('pre-compact', [f('a', 'block', 'wait')]).reply, { decision: 'block', reason: 'a: wait' });
});

test('subagent-start inject: SubagentStart additionalContext with the id: message line', () => {
  assert.deepEqual(composeReply('subagent-start', [f('a', 'inject', 'x')]).reply,
    { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'a: x' } });
});

test('never allow: no combination of effects emits an allow', () => {
  const effects = ['block', 'inject'];
  for (let mask = 1; mask < 1 << effects.length; mask++) {
    const fires = effects.filter((_, i) => mask & (1 << i)).map((e, i) => f(`g${i}`, e, 'm'));
    for (const m of MOMENTS) {
      const { reply } = composeReply(m, fires);
      assert.ok(!JSON.stringify(reply).includes('"allow"'));
      const r = /** @type {{ hookSpecificOutput?: { permissionDecision?: string } } | null} */ (reply);
      const pd = r?.hookSpecificOutput?.permissionDecision;
      assert.ok(pd === undefined || pd === 'deny');
    }
  }
});

test('message text: blank or non-string message gives no line, block gets a default reason', () => {
  for (const message of ['', '  ', undefined, 5]) {
    assert.equal(composeReply('prompt-submit', [{ id: 'a', effect: 'inject', message }]).reply, null);
  }
  assert.equal(/** @type {{ hookSpecificOutput: { permissionDecisionReason: string } }} */ (composeReply('before-tool', [{ id: 'a', effect: 'block', message: '' }]).reply).hookSpecificOutput.permissionDecisionReason, 'a: blocked');
  assert.equal(/** @type {{ reason: string }} */ (composeReply('prompt-submit', [f('a', 'block', '')]).reply).reason, 'a: blocked');
});

test('message text: quotes, newlines and unicode pass through untouched', () => {
  const msg = 'say "hi" é\nline 2';
  const { reply } = composeReply('prompt-submit', [f('a', 'block', msg)]);
  assert.equal(/** @type {{ reason: string }} */ (reply).reason, `a: ${msg}`);
  assert.deepEqual(JSON.parse(JSON.stringify(reply)), reply);
});

test('every message line starts with its guard id', () => {
  const { reply } = composeReply('before-tool', [f('x1', 'block', 'one'), f('z3', 'block', 'three')]);
  const lines = /** @type {{ hookSpecificOutput: { permissionDecisionReason: string } }} */ (reply).hookSpecificOutput.permissionDecisionReason.split('\n');
  assert.deepEqual(lines, ['x1: one', 'z3: three']);
  const inj = /** @type {{ hookSpecificOutput: { additionalContext: string } }} */ (composeReply('prompt-submit', [f('x1', 'inject', 'one'), f('y2', 'inject', 'two')]).reply).hookSpecificOutput.additionalContext.split('\n');
  assert.deepEqual(inj, ['x1: one', 'y2: two']);
});

test('malformed fires are skipped without throwing', () => {
  const bad = [null, 'x', {}, { id: '', effect: 'block' }, { id: 'a' }, { id: 'a', effect: 'teleport' }];
  for (const b of bad) assert.deepEqual(composeReply('before-tool', [b]), { reply: null, errors: [] });
  assert.deepEqual(composeReply('before-tool', null), { reply: null, errors: [] });
  assert.deepEqual(composeReply('before-tool', undefined), { reply: null, errors: [] });
});

test('composeReply does not mutate its input', () => {
  const fires = deepFreeze([f('a', 'block', 'b'), f('c', 'inject', 'i')]);
  assert.doesNotThrow(() => composeReply('before-tool', fires));
});

test('CELLS is the envelope: before-tool inject and after-tool block compose no reply', () => {
  assert.deepEqual(composeReply('before-tool', [f('a', 'inject', 'x')]), { reply: null, errors: [] });
  assert.deepEqual(composeReply('after-tool', [f('a', 'block', 'x')]), { reply: null, errors: [] });
  assert.deepEqual(composeReply('turn-end', [f('a', 'inject', 'x')]), { reply: null, errors: [] });
});
