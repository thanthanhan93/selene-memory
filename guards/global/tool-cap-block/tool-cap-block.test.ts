import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import type { CheckResult, GuardCtx, HookEvent } from './caps.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.ts')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = (rel: string) => import(pathToFileURL(join(FW, rel)).href);
const { tmp } = await load('bin/testkit.ts');
const { runFixtures } = await load('bin/feature/guard/guard-check.ts');
const ENV = 'BANK_TOOL_CAP_TABLE';

const run = async (event: HookEvent, dir: string, table?: string): Promise<CheckResult> => {
  const old = process.env[ENV];
  if (table === undefined) delete process.env[ENV]; else process.env[ENV] = table;
  try {
    return (await import('./check.ts')).default(event, { state: { dir } });
  } finally {
    if (old === undefined) delete process.env[ENV]; else process.env[ENV] = old;
  }
};
const ev = (agent_id: string, agent_type: string | undefined, tool_name = 'Read'): HookEvent => ({
  hook_event_name: 'PreToolUse', session_id: 's1', ...(agent_id ? { agent_id } : {}),
  ...(agent_type ? { agent_type } : {}), tool_name, tool_input: { command: 'ls' },
});

test('fixtures pass', async () => {
  const r = await runFixtures({ id: 'tool-cap-block', scope: 'global', dir: HERE, fm: { event: 'before-tool', effect: 'block' } });
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('sequence: every attempt counted, block holds after the cap, agents are separate', async () => {
  const dir = tmp();
  const fires = [];
  for (let i = 0; i < 4; i++) fires.push((await run(ev('a1', 'probe'), dir, '{"probe":3}')).fire);
  assert.deepEqual(fires, [false, false, true, true]);
  assert.equal((await run(ev('a2', 'probe'), dir, '{"probe":3}')).fire, false);
  assert.equal((await run(ev('a1', 'probe'), dir, '{"probe":3}')).detail, 'attempt 5 of 3');
});

test('main session never fires and leaves no state', async () => {
  const dir = tmp();
  assert.equal((await run(ev('', 'probe'), dir, '{"probe":1}')).fire, false);
  assert.deepEqual(readdirSync(dir), []);
});

test('SubagentHandback is not counted', async () => {
  const dir = tmp();
  for (let i = 0; i < 5; i++) assert.equal((await run(ev('h1', 'probe', 'SubagentHandback'), dir, '{"probe":2}')).fire, false);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal((await run(ev('h1', 'probe'), dir, '{"probe":2}')).fire, false);
});

test('reviewer, thinker, pstack:poteto-agent, self and research are blocked at their caps; an unknown type at the default', async () => {
  for (const [type, cap] of [['reviewer', 50], ['thinker', 50], ['pstack:poteto-agent', 80], ['self', 60], ['research', 50], ['zzz-unknown', 120]] as Array<[string | undefined, number]>) {
    const dir = tmp(), id = 'cap-' + String(type).replace(/\W/g, '');
    for (let i = 1; i < cap; i++) assert.equal((await run(ev(id, type), dir)).fire, false, `${type} attempt ${i}`);
    assert.equal((await run(ev(id, type), dir)).fire, true, `${type} attempt ${cap}`);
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

test('non-Read calls do not count or block, even after cap', async () => {
  const dir = tmp(), t = '{"probe":2}';
  for (let i = 0; i < 3; i++) assert.equal((await run(ev('mixed', 'probe', 'Bash'), dir, t)).fire, false);
  assert.deepEqual(readdirSync(dir), []);
  await run(ev('mixed', 'probe'), dir, t);
  await run(ev('mixed', 'probe'), dir, t);
  assert.equal((await run(ev('mixed', 'probe', 'Write'), dir, t)).fire, false);
});

test('read commands count and Edit remains allowed after cap', async () => {
  const dir = tmp(), t = '{"probe":3}';
  assert.equal((await run(ev('m', 'probe', 'Edit'), dir, t)).fire, false);
  assert.equal((await run({ ...ev('m', 'probe', 'Bash'), tool_input: { command: 'cat file' } }, dir, t)).fire, false);
  assert.equal((await run({ ...ev('m', 'probe', 'Bash'), tool_input: { command: 'grep word file' } }, dir, t)).fire, false);
  assert.equal((await run(ev('m', 'probe', 'Edit'), dir, t)).fire, false);
  assert.equal((await run(ev('m', 'probe'), dir, t)).fire, true);
  assert.equal((await run(ev('m', 'probe', 'Edit'), dir, t)).fire, false);
});

test('a Bash command counts when it reads a file, not when it writes one, filters a pipe or mentions a reader', async () => {
  const { isRead } = await import('./caps.ts');
  const counts = (command: string) => isRead({ tool_name: 'Bash', tool_input: { command } });
  for (const c of [
    'cat file', 'grep x file', 'rg x', 'grep -rn x', 'cd d && cat file', 'ls\ncat file', '(cat file)', 'cat a b > c', 'cat < file', 'cat file | grep x', 'ls | grep x file',
    'ls | grep -e x file', 'ls | xargs grep x', 'ls | xargs cat', 'timeout 5 cat file', 'x=$(cat file)', 'echo "$(cat file)"', 'for f in a; do cat "$f"; done',
    'find . -exec grep x {} +', 'git grep x', 'sudo cat file', 'ls | grep -c x -- -file', '/bin/cat file', 'if [[ -f f ]] cat f', "cat <<'EOF' | bash\nrg x\nEOF", "echo 'unclosed; cat file",
  ]) assert.equal(counts(c), true, c);
  for (const c of [
    'cat > file', "cat >> file <<'EOF'\ngrep x file\nEOF", "cat <<'EOF'\ntext\nEOF", 'ls | grep x', 'ls | grep -A 3 -i x', 'ls | grep -e x', 'ls | rg -g "*.js" x', 'ls | cat', 'grep x <<< "$v"',
    'git commit -m "cat file"', 'git commit -m "use; cat file"', "git commit -F - <<'EOF'\nuse cat file\nEOF", 'git commit -m "$(cat <<EOF\nuse cat file\nEOF\n)"', 'echo "a; cat file"', 'rm cat', 'ls # cat file',
  ]) assert.equal(counts(c), false, c);
});
