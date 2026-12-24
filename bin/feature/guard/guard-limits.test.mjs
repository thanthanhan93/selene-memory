import test from 'node:test';
import assert from 'node:assert/strict';
import { tmp } from '../../testkit.mjs';
import { readdirSync } from 'node:fs';
import { DISPATCH_TIMEOUT_MS, unclaimed, claim, withDeadline } from './guard-limits.mjs';

/** @template T @param {Record<string, string | undefined>} vars @param {() => T} fn @returns {T} */
const withEnv = (vars, fn) => {
  /** @type {Record<string, string | undefined>} */
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

test('DISPATCH_TIMEOUT_MS: default 4000 (below the adapter 5000), env BANK_GUARD_DISPATCH_TIMEOUT_MS wins, junk falls back', () => {
  assert.equal(withEnv({ BANK_GUARD_DISPATCH_TIMEOUT_MS: undefined }, DISPATCH_TIMEOUT_MS), 4000);
  assert.equal(withEnv({ BANK_GUARD_DISPATCH_TIMEOUT_MS: '250' }, DISPATCH_TIMEOUT_MS), 250);
  for (const junk of ['x', '0', '-2', '2.5', '']) assert.equal(withEnv({ BANK_GUARD_DISPATCH_TIMEOUT_MS: junk }, DISPATCH_TIMEOUT_MS), 4000, junk);
});

test('unclaimed and claim: a notice stays unclaimed until claimed, per session and key', () => {
  const dir = tmp();
  /** @param {unknown} s @param {unknown} g */
  const once = (s, g) => { const u = unclaimed(s, g); claim(s, g); return u; };
  withEnv({ TMPDIR: dir }, () => {
    assert.equal(unclaimed('s', 'g'), true);
    assert.equal(unclaimed('s', 'g'), true);
    assert.equal(once('s', 'g'), true);
    assert.equal(once('s', 'g'), false);
    assert.equal(once('s', 'h'), true);
    assert.equal(once('t', 'g'), true);
    const before = readdirSync(dir).length;
    for (const [s, g] of [['', 'g'], [undefined, 'g'], ['///', 'g'], ['s', ''], ['s', undefined], ['s', '///']]) assert.equal(once(s, g), false, `${s}/${g}`);
    assert.equal(once('../x y', 'é/g'), true);
    const names = readdirSync(dir);
    assert.equal(names.length, before + 1);
    for (const n of names) assert.match(n, /^[A-Za-z0-9_-]+$/);
  });
});

test('withDeadline: a value inside the deadline passes through, falsy values too', async () => {
  for (const value of [0, '', undefined, 7]) assert.deepEqual(await withDeadline(Promise.resolve(value), 1000), { timedOut: false, value });
});

test('withDeadline: a promise that never settles times out', async () => {
  const r = await withDeadline(new Promise(() => {}), 5);
  assert.deepEqual(r, { timedOut: true });
  assert.equal('value' in r, false);
});

test('withDeadline: a rejection propagates', async () => {
  await assert.rejects(withDeadline(Promise.reject(new Error('boom')), 1000), /boom/);
});

test('withDeadline: the timer is cleared', async () => {
  assert.deepEqual(await withDeadline(Promise.resolve('x'), 60000), { timedOut: false, value: 'x' });
  assert.deepEqual(await withDeadline(Promise.resolve('y'), 5), { timedOut: false, value: 'y' });
});
