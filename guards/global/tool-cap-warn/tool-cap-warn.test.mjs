import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.mjs')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = rel => import(pathToFileURL(join(FW, rel)).href);
const { tmp } = await load('bin/testkit.mjs');
const { runFixtures } = await load('bin/feature/guard/guard-check.mjs');
const ENV = 'BANK_TOOL_CAP_TABLE';

// Calls check.mjs directly; env is set and restored around the call (the import is cached).
const run = async (event, dir, table) => {
  const old = process.env[ENV];
  if (table === undefined) delete process.env[ENV]; else process.env[ENV] = table;
  try {
    return (await import('./check.mjs')).default(event, { state: { dir } });
  } finally {
    if (old === undefined) delete process.env[ENV]; else process.env[ENV] = old;
  }
};
const ev = (agent_id, agent_type, tool_name = 'Read') => ({
  hook_event_name: 'PostToolUse', session_id: 's1', ...(agent_id ? { agent_id } : {}),
  ...(agent_type ? { agent_type } : {}), tool_name, tool_input: { command: 'ls' },
});

test('fixtures pass', async () => {
  const r = await runFixtures({ id: 'tool-cap-warn', scope: 'global', dir: HERE, fm: { event: 'after-tool', effect: 'inject' } });
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('sequence: warns once at 80 percent per agent_id, leaves a marker', async () => {
  const dir = tmp(), t = '{"probe":10}';
  const fires = [];
  let detail;
  for (let i = 1; i <= 12; i++) {
    const r = await run(ev('a1', 'probe'), dir, t);
    fires.push(r.fire);
    if (r.fire) detail = r.detail;
  }
  assert.deepEqual(fires, [...Array(7).fill(false), true, false, false, false, false]);
  assert.match(detail, /8\/10/);
  assert.equal(existsSync(join(dir, 'warned-a1')), true);
  for (let i = 1; i < 8; i++) assert.equal((await run(ev('a2', 'probe'), dir, t)).fire, false, `a2 call ${i}`);
  assert.equal((await run(ev('a2', 'probe'), dir, t)).fire, true);
});

test('threshold rounds up', async () => {
  for (const [cap, at] of [[5, 4], [6, 5]]) {
    const dir = tmp(), t = JSON.stringify({ probe: cap }), id = 'r' + cap;
    for (let i = 1; i < at; i++) assert.equal((await run(ev(id, 'probe'), dir, t)).fire, false, `cap ${cap} call ${i}`);
    assert.equal((await run(ev(id, 'probe'), dir, t)).fire, true, `cap ${cap} call ${at}`);
  }
});

test('main session never fires and leaves no state', async () => {
  const dir = tmp();
  assert.equal((await run(ev('', 'probe'), dir, '{"probe":1}')).fire, false);
  assert.deepEqual(readdirSync(dir), []);
});

test('SubagentHandback is not counted', async () => {
  const dir = tmp(), t = '{"probe":2}';
  for (let i = 0; i < 5; i++) assert.equal((await run(ev('h1', 'probe', 'SubagentHandback'), dir, t)).fire, false);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal((await run(ev('h1', 'probe'), dir, t)).fire, false);
  assert.equal((await run(ev('h1', 'probe'), dir, t)).fire, true);
});

test('reviewer, thinker, pstack:poteto-agent, self and research are warned at 80 percent of their caps', async () => {
  for (const [type, at] of /** @type {Array<[string | undefined, number]>} */ ([['reviewer', 40], ['thinker', 40], ['pstack:poteto-agent', 64], ['self', 48], ['research', 40], ['zzz-unknown', 96]])) {
    const dir = tmp(), id = 'cap-' + String(type).replace(/\W/g, '');
    for (let i = 1; i < at; i++) assert.equal((await run(ev(id, type), dir)).fire, false, `${type} call ${i}`);
    assert.equal((await run(ev(id, type), dir)).fire, true, `${type} call ${at}`);
  }
});

test('env override: normalised lookup; invalid value or JSON falls back to default', async () => {
  const dir = tmp();
  assert.equal((await run(ev('o1', 'pstack:reviewer'), dir, '{"reviewer":2}')).fire, false);
  assert.equal((await run(ev('o1', 'pstack:reviewer'), dir, '{"reviewer":2}')).fire, true);
  for (const [id, t] of [['o2', '{"probe":"x"}'], ['o3', 'not json']]) {
    await run(ev(id, 'probe'), dir, t);
    assert.equal((await run(ev(id, 'probe'), dir, t)).fire, false, t);
  }
});

test('fail open: no state dir', async () => {
  assert.equal((await run(ev('f1', 'probe'), '', '{"probe":1}')).fire, false);
});

test('GUARD.md body records the accepted limit', () => {
  const body = readFileSync(join(HERE, 'GUARD.md'), 'utf8').split(/^---\n/m)[2];
  assert.match(body, /80 percent of your read-call budget/);
  assert.ok(body.trim().length <= 400);
});

test('non-Read calls do not count or block, even after cap', async () => {
  const dir = tmp(), t = '{"probe":2}';
  for (let i = 0; i < 3; i++) assert.equal((await run(ev('mixed', 'probe', 'Bash'), dir, t)).fire, false);
  assert.deepEqual(readdirSync(dir), []);
  await run(ev('mixed', 'probe'), dir, t);
  await run(ev('mixed', 'probe'), dir, t);
  assert.equal((await run(ev('mixed', 'probe', 'Edit'), dir, t)).fire, false);
});
