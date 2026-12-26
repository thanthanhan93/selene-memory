import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import type { CheckResult, HookEvent } from '../tool-cap-block/caps.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.ts')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const { runFixtures } = await import(pathToFileURL(join(FW, 'bin/feature/guard/guard-check.ts')).href);
const ENV = 'BANK_TOOL_CAP_TABLE';

const run = async (event: HookEvent, table?: string): Promise<CheckResult> => {
  const old = process.env[ENV];
  if (table === undefined) delete process.env[ENV]; else process.env[ENV] = table;
  try { return (await import('./check.ts')).default(event); }
  finally { if (old === undefined) delete process.env[ENV]; else process.env[ENV] = old; }
};
const ev = (agent_id: string | null, agent_type: string | null): HookEvent => ({ hook_event_name: 'SubagentStart', session_id: 's1', ...(agent_id ? { agent_id } : {}), ...(agent_type ? { agent_type } : {}) });

test('fixtures pass', async () => {
  const r = await runFixtures({ id: 'tool-call-inject', scope: 'global', dir: HERE, fm: { event: 'subagent-start', effect: 'inject' } });
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('reviewer, thinker, pstack:poteto-agent, self and research are told their read-call caps', async () => {
  for (const [type, cap] of [['reviewer', 50], ['thinker', 50], ['pstack:poteto-agent', 80], ['self', 60], ['research', 50]]) {
    assert.equal((await run(ev('a', String(type)))).detail, `Budget: ${cap} read calls (Read, Grep, Bash cat/grep/rg) for subagent type ${String(type)}; other tools do not count.`, String(type));
  }
});

test('unknown type: default 120; env table overrides', async () => {
  assert.match((await run(ev('a', 'mystery'))).detail ?? '', /Budget: 120 read calls /);
  assert.match((await run(ev('a', 'external:mystery'))).detail ?? '', /Budget: 120 read calls /);
  assert.match((await run(ev('a', 'mystery'), '{"mystery":9}')).detail ?? '', /Budget: 9 read calls /);
});

test('main session (no agent_id) never fires', async () => {
  assert.deepEqual(await run(ev(null, 'implementer')), { fire: false });
});
