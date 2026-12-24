import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../../bin/registry.mjs';
import { writeRoleEntry } from '../../bin/entity/role-map.mjs';
import { ledgerSandbox, readLedger } from '../test-helpers.mjs';

// adapters/claude/fixtures/Stop.json was not recorded from the Claude CLI; it follows the Claude Code Stop hook input shape.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const hooks = JSON.parse(readFileSync(new URL('../../hooks/hooks.json', import.meta.url), 'utf8')).hooks;
const commands = Object.values(hooks).flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command)));
const bankArgs = commands.map(command => {
  const m = command.match(/bin\/bank\.mjs"\s+(.+)$/);
  assert.ok(m, command);
  return m[1].trim();
});

test('hooks.json wires only repo commands and no dropped PoC commands; timeouts are at least twice guard_dispatch_ms', () => {
  const names = new Set(COMMANDS.map(c => c.name));
  for (const args of bankArgs) {
    const first = args.split(/\s+/)[0];
    assert.ok(names.has(first), `unknown command in hooks.json: ${args}`);
  }
  for (const dropped of ['skills-sync', 'curate-bg', 'audit', 'log-stub', 'log-sweep', 'tool-event']) {
    assert.equal(bankArgs.some(a => a === dropped || a.startsWith(`${dropped} `)), false, dropped);
  }
  const guardDispatchMs = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8')).timeouts.guard_dispatch_ms.default;
  for (const groups of Object.values(hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        if (hook.timeout !== undefined) assert.ok(hook.timeout * 1000 >= 2 * guardDispatchMs, hook.command);
      }
    }
  }
});

test('Stop: the hooks.json ledger-hook command records a top-level reviewer session review once with meta.via session', () => {
  const commandsForStop = hooks.Stop.flatMap(g => g.hooks.map(h => h.command)).filter(c => /\bledger-hook\b/.test(c));
  assert.equal(commandsForStop.length, 1);
  const { bank, wt, proj, env } = ledgerSandbox('claude-stop-');
  writeRoleEntry('term_rev_claude', 'reviewer', { bank });
  const input = JSON.parse(readFileSync(new URL('./fixtures/Stop.json', import.meta.url), 'utf8'));
  input.session_id = 'ses_demo_claude_stop_1';
  input.cwd = wt;
  const r = spawnSync('/bin/sh', ['-c', commandsForStop[0]], {
    cwd: wt,
    env: { ...env, MEMORY_BANK: bank, BANK_FRAMEWORK: ROOT, ORCA_TERMINAL_HANDLE: 'term_rev_claude' },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const rows = readLedger(bank, proj).filter(row => row.action === 'review');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cli, 'claude');
  assert.equal(rows[0].session, 'ses_demo_claude_stop_1');
  assert.equal(rows[0].role, 'reviewer');
  assert.equal(rows[0].meta.via, 'session');
  assert.equal(rows[0].meta.child_session, null);
  assert.equal(rows[0].meta.dispatch_id, null);
  assert.equal(rows[0].meta.verdict, 'APPROVE');
  assert.equal(rows[0].meta.range, '1111111..2222222');
});
