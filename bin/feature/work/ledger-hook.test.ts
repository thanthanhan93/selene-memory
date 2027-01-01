import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { SCRIPT, tmp, mkrepo, g } from '../../testkit.ts';
import { spawnProc } from '../../testkit/proc.ts';
import { appendAction, readActions, withLedgerLock } from '../../entity/action-ledger.ts';
import { writeRoleEntry, readRoleEntry, readSessionRoles, sessionHandleDir, sessionHandlePath } from '../../entity/role-map.ts';
import { linkText } from '../../entity/backlog.ts';

function makeSandbox() {
  const root = tmp();
  const bank = join(root, 'bank');
  const proj = 'demo-proj';
  const repo = mkrepo(proj, 'main');
  const wt = join(root, 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat-ledger');
  mkdirSync(join(bank, 'work', proj, 'backlog'), { recursive: true });
  writeFileSync(join(bank, 'work', proj, 'backlog', 'feat-ledger.md'), '# Feat Ledger\n');
  writeFileSync(join(bank, 'work', proj, 'backlog', 'feat-ledger.claim'), linkText('feat-ledger', repo));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  chmodSync(join(bin, 'gh'), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MEMORY_BANK: bank,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: '',
    ORCA_AGENT_LAUNCH: '',
    CLAUDECODE: '',
    CLAUDE_CODE_SESSION_ID: '',
    OPENCODE: '',
    OPENCODE_CLIENT: '',
    OPENCODE_PID: '',
    OPENCODE_SESSION_ID: '',
    ANTIGRAVITY_AGENT: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    AGY: '',
  };
  return { root, bank, repo, wt, proj, env };
}

function runHook(cli: string, payload: string | Record<string, unknown>, { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) {
  return spawnSync(process.execPath, [SCRIPT, 'ledger-hook', '--cli', cli], {
    cwd,
    env,
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
}

function runHooksAtOnce(cli: string, payloads: Record<string, unknown>[], { root, cwd, env, t }: { root: string; cwd: string; env: NodeJS.ProcessEnv; t: import('node:test').TestContext }) {
  return Promise.all(payloads.map((payload, i) => {
    const input = join(root, `event-${i}.json`);
    writeFileSync(input, JSON.stringify(payload));
    return spawnProc(
      '/bin/sh',
      ['-c', 'input="$1"; shift; exec "$@" < "$input"', 'sh', input, process.execPath, SCRIPT, 'ledger-hook', '--cli', cli],
      { cwd, env, t },
    ).done;
  }));
}

async function runDuplicateHooksAtOnce(cli: string, payload: Record<string, unknown>, { root, cwd, env, t }: { root: string; cwd: string; env: NodeJS.ProcessEnv; t: import('node:test').TestContext }) {
  const results = await runHooksAtOnce(cli, Array.from({ length: 12 }, () => payload), { root, cwd, env: { ...env, BANK_GIT_TIMEOUT_MS: '60000' }, t });
  for (const r of results) assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
}

const rowsOf = (bank: string, proj: string) => readActions({ project: proj, bank });

test('claude subagent: PostToolUse Agent writes dispatch; matching SubagentStop writes one unit:done and a review', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const disp = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-cl-1',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'implementer', model: 'haiku', effort: 'low', prompt: 'do work' },
    tool_response: { agentId: 'child-cl-1', resolvedModel: 'role-fast', status: 'async_launched' },
  }, { cwd: wt, env });
  assert.equal(disp.status, 0, disp.stderr);

  const stop1 = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-cl-1',
    cwd: wt,
    agent_id: 'child-cl-1',
    agent_type: 'implementer',
    last_assistant_message: 'Done.\nCOMMIT: abc1234\nTESTS: pass',
  }, { cwd: wt, env });
  assert.equal(stop1.status, 0, stop1.stderr);
  const stop2 = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-cl-1',
    cwd: wt,
    agent_id: 'child-cl-1',
    agent_type: 'implementer',
    last_assistant_message: 'Done again.\nCOMMIT: def5678\nTESTS: pass',
  }, { cwd: wt, env });
  assert.equal(stop2.status, 0, stop2.stderr);

  const revDisp = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-cl-1',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', prompt: 'review the diff' },
    tool_response: { agentId: 'child-rev-1', status: 'async_launched' },
  }, { cwd: wt, env });
  assert.equal(revDisp.status, 0, revDisp.stderr);
  const reviewMsg = 'VERDICT: APPROVE\nREVIEWED: 1234567..abcdef0\n- [high] missing guard - a.mjs:1 - add check\n- [low] bold label - a.mjs:2 - strip stars';
  const revStop1 = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-cl-1',
    cwd: wt,
    agent_id: 'child-rev-1',
    agent_type: 'reviewer',
    last_assistant_message: reviewMsg,
  }, { cwd: wt, env });
  assert.equal(revStop1.status, 0, revStop1.stderr);
  const revStop2 = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-cl-1',
    cwd: wt,
    agent_id: 'child-rev-1',
    agent_type: 'reviewer',
    last_assistant_message: reviewMsg,
  }, { cwd: wt, env });
  assert.equal(revStop2.status, 0, revStop2.stderr);
  const revStop3 = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-cl-1',
    cwd: wt,
    agent_id: 'child-rev-1',
    agent_type: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1234567..9999999',
  }, { cwd: wt, env });
  assert.equal(revStop3.status, 0, revStop3.stderr);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => [r.action, r.meta?.child_session]), [
    ['dispatch', 'child-cl-1'],
    ['unit:done', 'child-cl-1'],
    ['dispatch', 'child-rev-1'],
    ['unit:done', 'child-rev-1'],
    ['review', 'child-rev-1'],
    ['review', 'child-rev-1'],
  ]);
  assert.equal(rows[0].role, 'implementer');
  assert.equal(rows[0].item, 'feat-ledger');
  assert.equal(rows[0].meta?.model, 'haiku');
  assert.equal(rows[0].meta?.resolved_model, 'role-fast');
  assert.equal(rows[0].meta?.effort, 'low');
  assert.equal(rows[1].meta?.commit, 'abc1234');
  assert.equal(rows[1].meta?.tests, 'pass');
  assert.equal(rows[4].role, 'reviewer');
  assert.equal(rows[4].meta?.verdict, 'APPROVE');
  assert.equal(rows[4].meta?.range, '1234567..abcdef0');
  assert.deepEqual(rows[4].meta?.findings, { high: 1, low: 1 });
  assert.equal(rows[5].meta?.range, '1234567..9999999');
});

test('unit:done needs a matching dispatch row: fork with no type writes nothing; repeat stop keeps first role and adds no unit:done', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const fork = runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-fork-1',
    cwd: wt,
    agent_id: 'afork0000000001',
    last_assistant_message: 'summary',
  }, { cwd: wt, env });
  assert.equal(fork.status, 0);
  assert.deepEqual(rowsOf(bank, proj), []);

  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: 'parent-fork-1',
    cwd: wt,
    agent_id: 'abuilt1',
    agent_type: 'Explore',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-fork-1',
    cwd: wt,
    agent_id: 'abuilt1',
    agent_type: 'Explore',
    last_assistant_message: 'ok',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-fork-1',
    cwd: wt,
    agent_id: 'abuilt1',
    agent_type: 'Explore',
    last_assistant_message: 'ok again',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj).filter(r => r.action === 'unit:done');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'subagent');
  assert.equal(rows[0].meta?.child_session, 'abuilt1');
});

test('legacy matchSubagentDispatch fallback matches a null child_session dispatch by parent session', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-sess-a',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { type_name: 'self', prompt: 'Read prompts/agents/reviewer.md and act as that role.' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('agy', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-sess-other',
    cwd: wt,
    agent_id: 'child-other',
    agent_type: 'self',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('agy', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-sess-a',
    cwd: wt,
    agent_id: 'child-a',
    agent_type: 'self',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => [r.action, r.role, r.meta?.child_session, r.meta?.verdict ?? null]), [
    ['dispatch', 'reviewer', null, null],
    ['unit:done', 'reviewer', 'child-a', null],
    ['review', 'reviewer', 'child-a', 'APPROVE'],
  ]);
});

test('reviewer subagent without a dispatch row records each distinct review once and no unit:done', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const stop = (message: string) => runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-orphan',
    cwd: wt,
    agent_id: 'child-orphan',
    agent_type: 'reviewer',
    last_assistant_message: message,
  }, { cwd: wt, env });
  assert.equal(stop('still reading').status, 0);
  assert.deepEqual(rowsOf(bank, proj), []);
  assert.equal(stop('VERDICT: CHANGES\nREVIEWED: 1111111..2222222').status, 0);
  assert.equal(stop('VERDICT: CHANGES\nREVIEWED: 1111111..2222222').status, 0);
  assert.equal(stop('VERDICT: APPROVE\nREVIEWED: 1111111..2222222').status, 0);
  assert.equal(stop('VERDICT: blocked on access').status, 0);

  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.role, r.item, r.meta?.child_session, r.meta?.verdict, r.meta?.verdict_raw ?? null]), [
    ['review', 'reviewer', 'feat-ledger', 'child-orphan', 'CHANGES', null],
    ['review', 'reviewer', 'feat-ledger', 'child-orphan', 'APPROVE', null],
    ['review', 'reviewer', 'feat-ledger', 'child-orphan', null, 'blocked on access'],
  ]);
});

test('reviewer subagent with a dispatch row: a second, different verdict after unit:done is recorded, a repeat is not', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-rounds',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', prompt: 'review' },
    tool_response: { agentId: 'child-rounds' },
  }, { cwd: wt, env }).status, 0);
  for (const verdict of ['CHANGES', 'APPROVE', 'APPROVE']) {
    assert.equal(runHook('claude', {
      hook_event_name: 'SubagentStop',
      session_id: 'parent-rounds',
      cwd: wt,
      agent_id: 'child-rounds',
      agent_type: 'reviewer',
      last_assistant_message: `VERDICT: ${verdict}\nREVIEWED: 1111111..2222222`,
    }, { cwd: wt, env }).status, 0);
  }
  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.meta?.verdict ?? null]), [
    ['dispatch', null],
    ['unit:done', null],
    ['review', 'CHANGES'],
    ['review', 'APPROVE'],
  ]);
});

// Delete once no bank ledger holds two dispatch rows for one subagent child (written before dispatch rows were deduped).
test('subagent reviewer verdict after a generic unit:done takes the reviewer role from the latest dispatch row for the same child', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-late',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'poteto-agent', prompt: 'do work' },
    tool_response: { agentId: 'child-late' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-late',
    cwd: wt,
    agent_id: 'child-late',
    agent_type: 'poteto-agent',
    last_assistant_message: 'Done.',
  }, { cwd: wt, env }).status, 0);
  assert.ok(appendAction({
    action: 'dispatch',
    cli: 'claude',
    session: 'parent-late',
    role: 'reviewer',
    item: 'feat-ledger',
    detail: 'via=subagent role=reviewer model=inherit effort=- child=child-late',
    meta: { via: 'subagent', model: 'inherit', effort: null, child_session: 'child-late', dispatch_id: null },
  }, { bank, cwd: wt, env }));
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-late',
    cwd: wt,
    agent_id: 'child-late',
    agent_type: 'poteto-agent',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => [r.action, r.role]), [
    ['dispatch', 'poteto-agent'],
    ['unit:done', 'poteto-agent'],
    ['dispatch', 'reviewer'],
    ['review', 'reviewer'],
  ]);
  assert.equal(rows.filter(r => r.action === 'unit:done').length, 1);
  assert.equal(rows.filter(r => r.action === 'review').length, 1);
});

test('opencode and agy subagent reviewer dispatches record reviewer role, unit:done and review', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('opencode', {
    hook_event_name: 'PostToolUse',
    session_id: 'ses_parent_pa',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { agent: 'pstack:poteto-agent', description: 'review', prompt: 'Read prompts/agents/reviewer.md and review the diff.' },
    tool_response: { sessionID: 'ses_rev_pa', status: 'running' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', {
    hook_event_name: 'SubagentStop',
    session_id: 'ses_parent_pa',
    cwd: wt,
    agent_id: 'ses_rev_pa',
    agent_type: 'poteto-agent',
    status: 'completed',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env }).status, 0);

  assert.equal(runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-agy',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { type_name: 'self', prompt: 'Read prompts/agents/reviewer.md and act as that role.' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('agy', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-agy',
    cwd: wt,
    agent_id: 'child-agy-rev',
    agent_type: 'self',
    last_assistant_message: 'VERDICT: CHANGES\nREVIEWED: 3333333..4444444',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => [r.cli, r.action, r.role, r.meta?.verdict ?? null]), [
    ['opencode', 'dispatch', 'reviewer', null],
    ['opencode', 'unit:done', 'reviewer', null],
    ['opencode', 'review', 'reviewer', 'APPROVE'],
    ['agy', 'dispatch', 'reviewer', null],
    ['agy', 'unit:done', 'reviewer', null],
    ['agy', 'review', 'reviewer', 'CHANGES'],
  ]);
});

test('orca worker-start writes dispatch and role-map; worker_done writes one unit:done only for a matching dispatch, and one review per distinct report', () => {
  const { root, bank, repo, wt, proj, env } = makeSandbox();
  const specFile = join(root, 'spec.md');
  writeFileSync(specFile, 'Read worker.md\nRead prompts/agents/reviewer.md and act as that role.\n');

  const start = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-sess-1',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent antigravity --model gemini-4-hydrogen-medium --effort medium --worktree path:${wt} --spec-file ${specFile} --json` },
    tool_response: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_abc123', terminal: 'term_rev_99' } }),
  }, { cwd: repo, env });
  assert.equal(start.status, 0, start.stderr);

  const doneCmd = 'orca orchestration send --from term_rev_99 --type worker_done --subject "Approve" --body "VERDICT: APPROVE\\nREVIEWED: 1234567..abcdef0" --task-id task_1 --dispatch-id ctx_abc123 --outcome succeeded';
  const done = runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-agy-1',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: doneCmd },
    tool_response: '{"ok":true}',
  }, { cwd: wt, env });
  assert.equal(done.status, 0, done.stderr);

  const repeated = runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-agy-1',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: doneCmd },
    tool_response: '{"ok":true}',
  }, { cwd: wt, env });
  assert.equal(repeated.status, 0);

  const noMatch = runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-agy-2',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration send --from term_rev_99 --type worker_done --subject "Done" --body "VERDICT: APPROVE\\nREVIEWED: 1..2" --dispatch-id ctx_missing --outcome succeeded' },
    tool_response: '{"ok":true}',
  }, { cwd: wt, env });
  assert.equal(noMatch.status, 0);
  const noDispatchId = runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-agy-3',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration send --from term_rev_99 --type worker_done --subject "Done" --body "VERDICT: APPROVE" --outcome succeeded' },
    tool_response: '{"ok":true}',
  }, { cwd: wt, env });
  assert.equal(noDispatchId.status, 0);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => [r.action, r.meta?.dispatch_id]), [
    ['dispatch', 'ctx_abc123'],
    ['unit:done', 'ctx_abc123'],
    ['review', 'ctx_abc123'],
    ['review', 'ctx_missing'],
  ]);
  assert.equal(rows[0].cli, 'agy');
  assert.equal(rows[0].actor, 'term_rev_99');
  assert.equal(rows[0].role, 'reviewer');
  assert.equal(rows[0].item, 'feat-ledger');
  assert.equal(rows[0].meta?.dispatch_id, 'ctx_abc123');
  assert.equal(rows[1].meta?.dispatch_id, 'ctx_abc123');
  assert.equal(rows[1].meta?.status, 'succeeded');
  assert.equal(rows[2].meta?.verdict, 'APPROVE');
  assert.equal(rows[2].meta?.range, '1234567..abcdef0');
  assert.equal(readRoleEntry('term_rev_99', bank)?.role, 'reviewer');
});

const workerDone = (body: string, { dispatchId, session = 'worker-ses', from = '' }: { dispatchId: string; session?: string; from?: string }) => ({
  hook_event_name: 'PostToolUse',
  session_id: session,
  tool_name: 'Bash',
  tool_input: { command: `orca orchestration send${from ? ` --from ${from}` : ''} --type worker_done --subject done --body "${body}" --dispatch-id ${dispatchId}` },
  tool_response: '',
});

test('orca reviewer worker_done without a dispatch row records each distinct review once and no unit:done', () => {
  const { bank, wt, proj, env } = makeSandbox();
  writeRoleEntry('term_rev_orphan', 'reviewer', { bank });
  writeRoleEntry('term_impl_orphan', 'implementer', { bank });
  const done = (body: string, from = 'term_rev_orphan') => {
    const r = runHook('agy', { ...workerDone(body, { dispatchId: 'ctx_0a1', from }), cwd: wt }, { cwd: wt, env });
    assert.equal(r.status, 0, r.stderr);
  };
  done('no verdict yet');
  done('VERDICT: APPROVE', 'term_impl_orphan');
  assert.deepEqual(rowsOf(bank, proj), []);
  done('VERDICT: CHANGES\\nREVIEWED: 1111111..2222222');
  done('VERDICT: CHANGES\\nREVIEWED: 1111111..2222222');
  done('VERDICT: APPROVE\\nREVIEWED: 1111111..2222222');

  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.role, r.item, r.meta?.dispatch_id, r.meta?.verdict]), [
    ['review', 'reviewer', 'feat-ledger', 'ctx_0a1', 'CHANGES'],
    ['review', 'reviewer', 'feat-ledger', 'ctx_0a1', 'APPROVE'],
  ]);
});

test('orca worker_done without a dispatch row or role-map entry takes the reviewer role from the orca task spec', () => {
  const { root, bank, wt, proj, env } = makeSandbox();
  writeFileSync(join(root, 'bin', 'orca'), `#!/bin/sh\necho '${JSON.stringify({ result: { spec: 'Read prompts/agents/reviewer.md and act as that role.' } })}'\n`, { mode: 0o755 });
  const r = runHook('agy', { ...workerDone('VERDICT: APPROVE', { dispatchId: 'ctx_0a2' }), cwd: wt }, { cwd: wt, env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rowsOf(bank, proj).map(row => [row.action, row.role, row.meta?.verdict]), [['review', 'reviewer', 'APPROVE']]);
});

test('orca reviewer worker_done with a dispatch row: no verdict writes only unit:done, each later distinct verdict is recorded, a repeat from another session is not', () => {
  const { bank, repo, wt, proj, env } = makeSandbox();
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'lead-rounds',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent agy --worktree path:${wt} --spec "Read prompts/agents/reviewer.md" --json` },
    tool_response: { stdout: JSON.stringify({ result: { dispatchId: 'ctx_0a3', terminal: 'term_rounds' } }) },
  }, { cwd: repo, env }).status, 0);
  for (const [body, session] of [['no verdict', 'worker-r1'], ['VERDICT: CHANGES', 'worker-r1'], ['VERDICT: APPROVE', 'worker-r1'], ['VERDICT: APPROVE', 'worker-r2']]) {
    const r = runHook('agy', { ...workerDone(body, { dispatchId: 'ctx_0a3', session, from: 'term_rounds' }), cwd: wt }, { cwd: wt, env });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.meta?.verdict ?? null]), [
    ['dispatch', null],
    ['unit:done', null],
    ['review', 'CHANGES'],
    ['review', 'APPROVE'],
  ]);
});

test('orca worker_done followed by a matching session Stop records one review', () => {
  const { root, bank, repo, wt, proj, env } = makeSandbox();
  const specFile = join(root, 'spec.md');
  writeFileSync(specFile, 'Read worker.md\nRead prompts/agents/reviewer.md and act as that role.\n');
  const start = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-sess-1',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent agy --worktree path:${wt} --spec-file ${specFile} --json` },
    tool_response: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_rev_dedupe', terminal: 'term_rev_dedupe' } }),
  }, { cwd: repo, env });
  assert.equal(start.status, 0, start.stderr);

  const message = 'VERDICT: APPROVE\nREVIEWED: 1234567..abcdef0';
  const done = runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-agy-dedupe',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration send --from term_rev_dedupe --type worker_done --subject "Approve" --body "VERDICT: APPROVE\\nREVIEWED: 1234567..abcdef0" --dispatch-id ctx_rev_dedupe --outcome succeeded' },
    tool_response: '{"ok":true}',
  }, { cwd: wt, env });
  assert.equal(done.status, 0, done.stderr);

  const stop = runHook('agy', {
    hook_event_name: 'Stop',
    session_id: 'worker-agy-dedupe',
    cwd: wt,
    agent: 'reviewer',
    last_assistant_message: message,
  }, { cwd: wt, env });
  assert.equal(stop.status, 0, stop.stderr);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => r.action), ['dispatch', 'unit:done', 'review']);
  assert.equal(rows[2].meta?.verdict, 'APPROVE');
  assert.equal(rows[2].meta?.range, '1234567..abcdef0');
});

test('pr:open is recorded from gh pr create and dry-run writes nothing', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-sess-1',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'gh pr create --title "feat: ledger" --body "ok"' },
    tool_response: 'https://github.com/org/repo/pull/777\n',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-sess-1',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'gh pr create --dry-run --title "feat: x" --body "PR #123"' },
    tool_response: 'Would create PR #123',
  }, { cwd: wt, env }).status, 0);
  const rows = rowsOf(bank, proj);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'pr:open');
  assert.equal(rows[0].meta?.pr, 777);
  assert.equal(rows[0].meta?.url, 'https://github.com/org/repo/pull/777');
  assert.equal(rows[0].item, 'feat-ledger');
});

test('pr:open from outside a git repo records under the PR URL repo project', () => {
  const { bank, env } = makeSandbox();
  const outside = tmp();
  const r = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-sess-outside',
    cwd: outside,
    tool_name: 'Bash',
    tool_input: { command: 'gh pr create --title "feat: outside" --body "ok"' },
    tool_response: 'https://github.com/org/url-repo.git/pull/888\n',
  }, { cwd: outside, env });
  assert.equal(r.status, 0, r.stderr);
  const rows = rowsOf(bank, 'url-repo');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'pr:open');
  assert.equal(rows[0].meta?.pr, 888);
  assert.equal(rows[0].meta?.url, 'https://github.com/org/url-repo.git/pull/888');
});

test('separate reviewer session: Claude Stop with role-map, opencode Stop with agent, agy Stop with conversationId/session_id', () => {
  const { bank, wt, proj, env } = makeSandbox();
  writeRoleEntry('term_rev_claude', 'reviewer', { bank });

  const claude = runHook('claude', {
    hook_event_name: 'Stop',
    session_id: 'ses-cl-rev',
    cwd: wt,
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env: { ...env, ORCA_TERMINAL_HANDLE: 'term_rev_claude' } });
  assert.equal(claude.status, 0, claude.stderr);

  const oc = runHook('opencode', {
    hook_event_name: 'Stop',
    session_id: 'ses_oc_rev',
    cwd: wt,
    agent: 'reviewer',
    last_assistant_message: 'VERDICT: CHANGES\nREVIEWED: 3333333..4444444',
  }, { cwd: wt, env });
  assert.equal(oc.status, 0, oc.stderr);

  const agyConv = runHook('agy', {
    hook_event_name: 'Stop',
    conversationId: 'conv-agy-9',
    cwd: wt,
    role: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 5555555..6666666',
  }, { cwd: wt, env });
  assert.equal(agyConv.status, 0, agyConv.stderr);

  const agySess = runHook('agy', {
    hook_event_name: 'Stop',
    session_id: 'ses-agy-9',
    cwd: wt,
    agent_type: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 7777777..8888888',
  }, { cwd: wt, env });
  assert.equal(agySess.status, 0, agySess.stderr);

  const rows = rowsOf(bank, proj);
  assert.deepEqual(rows.map(r => r.action), ['review', 'review', 'review', 'review']);
  assert.ok(rows.every(r => r.meta?.via === 'session' && r.meta?.child_session === null && r.meta?.dispatch_id === null));
  assert.ok(rows.every(r => r.item === 'feat-ledger'));

  assert.equal(rows[0].cli, 'claude');
  assert.equal(rows[0].session, 'ses-cl-rev');
  assert.equal(rows[0].actor, 'term_rev_claude');
  assert.equal(rows[0].role, 'reviewer');
  assert.equal(rows[0].meta?.verdict, 'APPROVE');
  assert.equal(rows[0].meta?.range, '1111111..2222222');
  assert.equal(rows[0].detail, 'session=ses-cl-rev verdict=APPROVE range=1111111..2222222');

  assert.equal(rows[1].cli, 'opencode');
  assert.equal(rows[1].session, 'ses_oc_rev');
  assert.equal(rows[1].role, 'reviewer');
  assert.equal(rows[1].meta?.verdict, 'CHANGES');

  assert.equal(rows[2].cli, 'agy');
  assert.equal(rows[2].session, 'conv-agy-9');
  assert.equal(rows[2].role, 'reviewer');

  assert.equal(rows[3].cli, 'agy');
  assert.equal(rows[3].session, 'ses-agy-9');
  assert.equal(rows[3].role, 'reviewer');
  assert.equal(rows[3].meta?.range, '7777777..8888888');
});

test('separate reviewer session: no VERDICT writes nothing, repeated verdict/range is skipped, a new range adds a row, non-reviewer and session-role fallback', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const stopEvent = (extra: Record<string, unknown>) => ({
    hook_event_name: 'Stop',
    session_id: 'ses-oc-dedupe',
    cwd: wt,
    agent: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
    ...extra,
  });

  assert.equal(runHook('opencode', { ...stopEvent({}), last_assistant_message: 'all good' }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', stopEvent({ session_id: 'ses-impl' , agent: 'implementer' }), { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', stopEvent({}), { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', stopEvent({}), { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', stopEvent({ last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 2222222..3333333' }), { cwd: wt, env }).status, 0);

  mkdirSync(join(bank, '.cache'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'role-map-worker-sessions'), 'ses-ws-rev\treviewer\n');
  assert.equal(runHook('claude', {
    hook_event_name: 'Stop',
    session_id: 'ses-ws-rev',
    cwd: wt,
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 9999999..aaaaaaaa',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj).filter(r => r.action === 'review');
  assert.deepEqual(rows.map(r => [r.cli, r.session, r.meta?.verdict, r.meta?.range]), [
    ['opencode', 'ses-oc-dedupe', 'APPROVE', '1111111..2222222'],
    ['opencode', 'ses-oc-dedupe', 'APPROVE', '2222222..3333333'],
    ['claude', 'ses-ws-rev', 'APPROVE', '9999999..aaaaaaaa'],
  ]);
  assert.ok(!rows.some(r => r.session === 'ses-impl'));
  assert.ok(rows.every(r => r.meta?.via === 'session'));
});

test('session Stop with a non-bank agent falls back to role-map and session role', () => {
  const { bank, wt, proj, env } = makeSandbox();
  writeRoleEntry('term_build_rev', 'reviewer', { bank });
  const byMap = runHook('opencode', {
    hook_event_name: 'Stop',
    session_id: 'ses-build-map',
    cwd: wt,
    agent: 'build',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env: { ...env, ORCA_TERMINAL_HANDLE: 'term_build_rev' } });
  assert.equal(byMap.status, 0, byMap.stderr);

  mkdirSync(join(bank, '.cache'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'role-map-worker-sessions'), 'ses-build-role\treviewer\n');
  const bySession = runHook('opencode', {
    hook_event_name: 'Stop',
    session_id: 'ses-build-role',
    cwd: wt,
    agent: 'build',
    last_assistant_message: 'VERDICT: CHANGES\nREVIEWED: 3333333..4444444',
  }, { cwd: wt, env });
  assert.equal(bySession.status, 0, bySession.stderr);

  const rows = rowsOf(bank, proj).filter(r => r.action === 'review');
  assert.deepEqual(rows.map(r => [r.session, r.role, r.meta?.verdict, r.meta?.range]), [
    ['ses-build-map', 'reviewer', 'APPROVE', '1111111..2222222'],
    ['ses-build-role', 'reviewer', 'CHANGES', '3333333..4444444'],
  ]);
});

test('session Stop with a non-bank agent finds the reviewer role through the session handle mapping', () => {
  const { bank, wt, proj, env } = makeSandbox();
  writeRoleEntry('term_mapped_rev', 'reviewer', { bank });
  mkdirSync(sessionHandleDir(bank), { recursive: true });
  writeFileSync(sessionHandlePath('ses-mapped', bank), JSON.stringify({ handle: 'term_mapped_rev' }));
  const stop = runHook('opencode', {
    hook_event_name: 'Stop',
    session_id: 'ses-mapped',
    cwd: wt,
    agent: 'build',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env });
  assert.equal(stop.status, 0, stop.stderr);

  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.session, r.actor, r.role, r.meta?.verdict]), [
    ['review', 'ses-mapped', 'term_mapped_rev', 'reviewer', 'APPROVE'],
  ]);
});

test('simultaneous duplicate subagent Stops write one unit:done and one review', async t => {
  const { root, bank, wt, proj, env } = makeSandbox();
  const disp = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-race',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', prompt: 'review' },
    tool_response: { agentId: 'child-race' },
  }, { cwd: wt, env });
  assert.equal(disp.status, 0, disp.stderr);
  await runDuplicateHooksAtOnce('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'parent-race',
    cwd: wt,
    agent_id: 'child-race',
    agent_type: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { root, cwd: wt, env, t });
  assert.deepEqual(rowsOf(bank, proj).map(r => r.action), ['dispatch', 'unit:done', 'review']);
});

test('simultaneous duplicate session Stops write one review', async t => {
  const { root, bank, wt, proj, env } = makeSandbox();
  await runDuplicateHooksAtOnce('opencode', {
    hook_event_name: 'Stop',
    session_id: 'ses-race',
    cwd: wt,
    agent: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { root, cwd: wt, env, t });
  assert.deepEqual(rowsOf(bank, proj).map(r => r.action), ['review']);
});

test('simultaneous duplicate orca worker_done events write one unit:done and one review', async t => {
  const { root, bank, repo, wt, proj, env } = makeSandbox();
  const start = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'lead-race',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${wt} --spec "Read prompts/agents/reviewer.md" --json` },
    tool_response: { stdout: JSON.stringify({ result: { dispatchId: 'ctx_ace1', terminal: 'term_race' } }) },
  }, { cwd: repo, env });
  assert.equal(start.status, 0, start.stderr);
  await runDuplicateHooksAtOnce('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'worker-race',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration send --type worker_done --from term_race --dispatch-id ctx_ace1 --subject done --body "VERDICT: APPROVE"' },
    tool_response: '',
  }, { root, cwd: wt, env, t });
  assert.deepEqual(rowsOf(bank, proj).map(r => r.action), ['dispatch', 'unit:done', 'review']);
});

test('simultaneous distinct session Stops are all recorded on default timeouts', async t => {
  const { root, bank, wt, proj, env } = makeSandbox();
  const sessions = Array.from({ length: 24 }, (_, i) => `ses-distinct-${i}`);
  const results = await runHooksAtOnce('opencode', sessions.map(session => ({
    hook_event_name: 'Stop',
    session_id: session,
    cwd: wt,
    agent: 'reviewer',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  })), { root, cwd: wt, env, t });
  assert.deepEqual(results.map(r => r.code), sessions.map(() => 0));
  assert.deepEqual(rowsOf(bank, proj).map(r => r.session).sort(), [...sessions].sort());
});

test('a Stop that cannot take the ledger lock in time reports it and still records the review', () => {
  const { bank, wt, proj, env } = makeSandbox();
  withLedgerLock(proj, () => {
    const stop = runHook('opencode', {
      hook_event_name: 'Stop',
      session_id: 'ses-locked',
      cwd: wt,
      agent: 'reviewer',
      last_assistant_message: 'VERDICT: APPROVE',
    }, { cwd: wt, env: { ...env, BANK_LEDGER_LOCK_WAIT_MS: '1' } });
    assert.equal(stop.status, 0);
    assert.match(stop.stderr, /ledger demo-proj: lock held by another writer/);
  }, { bank });
  assert.deepEqual(rowsOf(bank, proj).map(r => [r.action, r.session, r.branch, r.item]), [['review', 'ses-locked', 'feat-ledger', 'feat-ledger']]);
});

test('dropped kinds are never written: git commit/merge and log-close Bash events, backlog comment/todo, role-register', () => {
  const { bank, repo, proj, env } = makeSandbox();
  for (const command of [
    'git commit -m "x"',
    'git merge feat-ledger',
    'node bin/bank.ts log-close work/demo-proj/log/2026-01-01-0100-a.md',
    'orca orchestration send --type status --subject hi --body ok',
  ]) {
    const r = runHook('claude', {
      hook_event_name: 'PostToolUse',
      session_id: 's-drop',
      cwd: repo,
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: '',
    }, { cwd: repo, env });
    assert.equal(r.status, 0, command);
  }
  assert.equal(rowsOf(bank, proj).length, 0);

  writeFileSync(join(bank, 'work', proj, 'backlog', 'plain-item.md'), '---\nkind: feat\nstatus: ready\n---\n# Plain item\nIntent: works\nTodo:\n');
  const bankRun = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(bankRun(['role-register', '--terminal', 'term_quiet', '--role', 'implementer']).status, 0);
  assert.equal(bankRun(['backlog', 'comment', 'plain-item', 'quiet comment']).status, 0);
  assert.equal(bankRun(['backlog', 'todo', 'plain-item', '--add', 'quiet todo']).status, 0);
  assert.equal(rowsOf(bank, proj).length, 0);
  assert.match(readFileSync(join(bank, 'work', proj, 'backlog', 'plain-item.md'), 'utf8'), /quiet comment/);
});

test('PreToolUse worker-start writes the spawning marker; --help writes none; invalid stdin exits 0 silently', () => {
  const { bank, repo, wt, env } = makeSandbox();
  const marker = join(bank, '.cache', 'role-map-spawning');
  assert.equal(runHook('claude', {
    hook_event_name: 'PreToolUse',
    session_id: 'pre-ign',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration worker-start --help' },
  }, { cwd: repo, env }).status, 0);
  assert.equal(existsSync(marker), false);
  assert.equal(runHook('claude', {
    hook_event_name: 'PreToolUse',
    session_id: 'pre-ws',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${wt} --spec "Read prompts/agents/implementer.md" --json` },
  }, { cwd: repo, env }).status, 0);
  assert.equal(existsSync(marker), true);

  const bad = runHook('claude', '{bad json', { cwd: wt, env });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.equal(bad.stderr, '');
  const empty = runHook('claude', '', { cwd: wt, env });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout + empty.stderr, '');
  const arr = runHook('claude', '[]', { cwd: wt, env });
  assert.equal(arr.status, 0);
  assert.equal(arr.stdout + arr.stderr, '');
});

test('lead prompt: one lead row and role-map entry survive repeated kickoff, follow-up dispatch and a seen worker-start', () => {
  const { bank, repo, wt, proj, env } = makeSandbox();
  const spec = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  const start = runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-lead-1',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${wt} --spec ${JSON.stringify(spec)} --json` },
    tool_response: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_lead_spec', terminal: 'term_lead_spec' } }),
  }, { cwd: repo, env });
  assert.equal(start.status, 0, start.stderr);
  assert.equal(rowsOf(bank, proj).filter(r => r.action === 'lead').length, 0, 'worker-start writes no lead row');

  const leadEnv = { ...env, ORCA_TERMINAL_HANDLE: 'term_lead_spec' };
  const kickoff = (session: string) => runHook('claude', {
    hook_event_name: 'UserPromptSubmit',
    session_id: session,
    cwd: wt,
    prompt: '/lead feat-ledger cheap',
  }, { cwd: wt, env: leadEnv });
  assert.equal(kickoff('lead-sess-1').status, 0);
  assert.equal(kickoff('lead-sess-1').status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'lead-sess-1',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'implementer', prompt: 'do work' },
    tool_response: { agentId: 'child-lead-follow' },
  }, { cwd: wt, env: leadEnv }).status, 0);
  assert.equal(kickoff('lead-sess-2').status, 0);

  const rows = rowsOf(bank, proj);
  const leads = rows.filter(r => r.action === 'lead');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].cli, 'claude');
  assert.equal(leads[0].actor, 'term_lead_spec');
  assert.equal(leads[0].session, 'lead-sess-1');
  assert.equal(leads[0].role, 'lead');
  assert.equal(leads[0].item, 'feat-ledger');
  assert.equal(leads[0].detail, 'via=prompt');
  assert.deepEqual(leads[0].meta, { via: 'prompt' });
  assert.equal(readRoleEntry('term_lead_spec', bank)?.role, 'lead');
  assert.equal(readRoleEntry('term_lead_spec', bank)?.item, 'feat-ledger');
  assert.equal(readSessionRoles(bank).get('lead-sess-1'), 'lead');
  assert.equal(rows.filter(r => r.action === 'dispatch').length, 2, 'dispatch rows unchanged');
});

test('lead prompt: resolves /lead <key> to the item and preserves an existing role-map item when none resolves', () => {
  const { bank, repo, proj, env } = makeSandbox();
  writeFileSync(join(bank, 'work', proj, 'backlog', 'sm-37-fix.md'), '---\nkey: SM-37\nkind: fix\nstatus: ready\n---\n# Fix\n');
  const keyed = runHook('claude', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'lead-key-sess',
    cwd: repo,
    prompt: '/lead SM-37 cheap',
  }, { cwd: repo, env: { ...env, ORCA_TERMINAL_HANDLE: 'term_key_lead' } });
  assert.equal(keyed.status, 0, keyed.stderr);
  const keyLead = rowsOf(bank, proj).filter(r => r.action === 'lead' && r.session === 'lead-key-sess');
  assert.equal(keyLead.length, 1);
  assert.equal(keyLead[0].item, 'sm-37-fix');
  assert.equal(readRoleEntry('term_key_lead', bank)?.item, 'sm-37-fix');

  writeRoleEntry('term_keep_lead', 'lead', { bank, item: 'old-item' });
  const kept = runHook('claude', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'lead-keep-sess',
    cwd: repo,
    prompt: '/lead',
  }, { cwd: repo, env: { ...env, ORCA_TERMINAL_HANDLE: 'term_keep_lead' } });
  assert.equal(kept.status, 0, kept.stderr);
  const keptLead = rowsOf(bank, proj).filter(r => r.action === 'lead' && r.session === 'lead-keep-sess');
  assert.equal(keptLead.length, 1);
  assert.equal(keptLead[0].item, '');
  assert.equal(readRoleEntry('term_keep_lead', bank)?.role, 'lead');
  assert.equal(readRoleEntry('term_keep_lead', bank)?.item, 'old-item');
});

test('subagent role from spec: acted role wins among several role files and an unacted role file does not steal it', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const specs = [
    ['Read prompts/agents/reviewer.md for context. Then Read prompts/agents/implementer.md and act as that role.', 'implementer'],
    ['Read prompts/agents/implementer.md. Also note prompts/agents/reviewer.md.', 'implementer'],
    ['Read prompts/agents/reviewer.md and review the diff.', 'reviewer'],
    ['Read prompts/agents/researcher.md first. Read prompts/commands/lead/SKILL.md and act as that role.', 'lead'],
  ];
  specs.forEach(([prompt], i) => {
    assert.equal(runHook('claude', {
      hook_event_name: 'PostToolUse',
      session_id: `role-spec-${i}`,
      cwd: wt,
      tool_name: 'Agent',
      tool_input: { prompt },
      tool_response: { agentId: `child-role-spec-${i}` },
    }, { cwd: wt, env }).status, 0);
  });
  assert.deepEqual(rowsOf(bank, proj).filter(r => r.action === 'dispatch').map(r => r.role), specs.map(s => s[1]));
});

test('subagent model: absent model records inherit; a Claude subagent with a model records the real model once', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'model-agy',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { type_name: 'self', prompt: 'Read prompts/agents/reviewer.md and act as that role.' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: 'model-start',
    cwd: wt,
    agent_id: 'child-model-start',
    agent_type: 'Explore',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 'model-start',
    cwd: wt,
    agent_id: 'child-model-start',
    agent_type: 'Explore',
    last_assistant_message: 'ok',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'model-claude',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'implementer', model: 'sonnet', effort: 'high', prompt: 'do work' },
    tool_response: { agentId: 'child-model-claude', resolvedModel: 'role-strong' },
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj).filter(r => r.action === 'dispatch');
  const agyRow = rows.find(r => r.cli === 'agy');
  assert.equal(agyRow?.meta?.model, 'inherit');
  assert.match(agyRow?.detail || '', /model=inherit/);
  const startRow = rows.find(r => r.session === 'model-start');
  assert.equal(startRow?.meta?.model, 'inherit');
  assert.match(startRow?.detail || '', /model=inherit/);
  const claudeRows = rows.filter(r => r.meta?.child_session === 'child-model-claude');
  assert.equal(claudeRows.length, 1);
  assert.equal(claudeRows[0].role, 'implementer');
  assert.equal(claudeRows[0].meta?.model, 'sonnet');
  assert.equal(claudeRows[0].meta?.resolved_model, 'role-strong');
  assert.match(claudeRows[0].detail, /model=sonnet/);
});

test('named subagent dispatches classify luna-bank:reviewer, agy type_name reviewer and opencode agent reviewer as reviewer', () => {
  const { bank, wt, proj, env } = makeSandbox();
  assert.equal(runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'named-claude',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'luna-bank:reviewer', prompt: 'review the diff' },
    tool_response: { agentId: 'child-named-claude' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('agy', {
    hook_event_name: 'PostToolUse',
    session_id: 'named-agy',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { type_name: 'reviewer', prompt: 'review the diff' },
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('opencode', {
    hook_event_name: 'PostToolUse',
    session_id: 'named-oc',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { agent: 'reviewer', prompt: 'review the diff' },
    tool_response: { sessionID: 'ses_named_oc' },
  }, { cwd: wt, env }).status, 0);

  const dispatches = rowsOf(bank, proj).filter(r => r.action === 'dispatch');
  assert.deepEqual(dispatches.map(r => [r.cli, r.role]), [
    ['claude', 'reviewer'],
    ['agy', 'reviewer'],
    ['opencode', 'reviewer'],
  ]);
});

test('one subagent hand-off is one dispatch row: SubagentStart and PostToolUse Agent for the same child record once in either order', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const start = (child: string) => runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: 'parent-dup-same',
    cwd: wt,
    agent_id: child,
    agent_type: 'implementer',
  }, { cwd: wt, env });
  const post = (child: string) => runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: 'parent-dup-same',
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'implementer', model: 'sonnet', effort: 'high', prompt: 'do work' },
    tool_response: { agentId: child, status: 'async_launched' },
  }, { cwd: wt, env });
  assert.equal(start('child-dup-start-first').status, 0);
  assert.equal(post('child-dup-start-first').status, 0);
  assert.equal(post('child-dup-post-first').status, 0);
  assert.equal(start('child-dup-post-first').status, 0);
  assert.equal(post('child-dup-post-again').status, 0);
  assert.equal(post('child-dup-post-again').status, 0);

  assert.deepEqual(rowsOf(bank, proj).filter(r => r.action === 'dispatch').map(r => r.meta?.child_session), [
    'child-dup-start-first',
    'child-dup-post-first',
    'child-dup-post-again',
  ]);
});

test('one subagent hand-off keeps the later PostToolUse details in its single dispatch row and the reviewer stop records a review', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const startFirstChild = 'child-rich-start-first';
  const postFirstChild = 'child-rich-post-first';
  const start = (child: string) => runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: `parent-${child}`,
    cwd: wt,
    agent_id: child,
    agent_type: 'poteto-agent',
  }, { cwd: wt, env });
  const post = (child: string) => runHook('claude', {
    hook_event_name: 'PostToolUse',
    session_id: `parent-${child}`,
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', model: 'sonnet', effort: 'high', prompt: 'review the diff' },
    tool_response: { agentId: child, resolvedModel: 'role-strong', status: 'async_launched' },
  }, { cwd: wt, env });
  const stop = (child: string) => runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: `parent-${child}`,
    cwd: wt,
    agent_id: child,
    agent_type: 'poteto-agent',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env });

  assert.equal(start(startFirstChild).status, 0);
  assert.equal(post(startFirstChild).status, 0);
  assert.equal(post(postFirstChild).status, 0);
  assert.equal(start(postFirstChild).status, 0);
  assert.equal(stop(startFirstChild).status, 0);
  assert.equal(stop(postFirstChild).status, 0);

  const rows = rowsOf(bank, proj);
  const richOf = (child: string) => {
    const dispatches = rows.filter(r => r.action === 'dispatch' && r.meta?.child_session === child);
    assert.equal(dispatches.length, 1, `one dispatch row for ${child}`);
    return [dispatches[0].role, dispatches[0].meta?.model, dispatches[0].meta?.resolved_model, dispatches[0].meta?.effort];
  };
  assert.deepEqual(richOf(startFirstChild), ['reviewer', 'sonnet', 'role-strong', 'high']);
  assert.deepEqual(richOf(postFirstChild), richOf(startFirstChild));
  assert.deepEqual(rows.filter(r => r.action === 'unit:done').map(r => [r.meta?.child_session, r.role]), [
    [startFirstChild, 'reviewer'],
    [postFirstChild, 'reviewer'],
  ]);
  assert.deepEqual(rows.filter(r => r.action === 'review' && r.meta?.via === 'subagent').map(r => [r.meta?.child_session, r.role, r.meta?.verdict]), [
    [startFirstChild, 'reviewer', 'APPROVE'],
    [postFirstChild, 'reviewer', 'APPROVE'],
  ]);
});

test('SubagentStart records the dispatch immediately before PostToolUse or SubagentStop arrives', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const child = 'child-in-flight';
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: 'parent-in-flight',
    cwd: wt,
    agent_id: child,
    agent_type: 'poteto-agent',
  }, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj);
  const dispatches = rows.filter(r => r.action === 'dispatch' && r.meta?.child_session === child);
  assert.equal(dispatches.length, 1, 'running subagent is visible immediately after SubagentStart');
  assert.equal(dispatches[0].role, 'poteto-agent');
  assert.equal(dispatches[0].meta?.model, 'inherit');
});

test('SubagentStart -> SubagentStop -> PostToolUse enriches dispatch and unit:done and records the missing review once', () => {
  const { bank, wt, proj, env } = makeSandbox();
  const child = 'child-stop-before-post';
  const session = 'parent-stop-before-post';
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStart',
    session_id: session,
    cwd: wt,
    agent_id: child,
    agent_type: 'poteto-agent',
  }, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', {
    hook_event_name: 'SubagentStop',
    session_id: session,
    cwd: wt,
    agent_id: child,
    agent_type: 'poteto-agent',
    last_assistant_message: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222',
  }, { cwd: wt, env }).status, 0);
  const postPayload = {
    hook_event_name: 'PostToolUse',
    session_id: session,
    cwd: wt,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', model: 'sonnet', effort: 'high', prompt: 'review the diff' },
    tool_response: { agentId: child, resolvedModel: 'role-strong', status: 'async_launched' },
  };
  assert.equal(runHook('claude', postPayload, { cwd: wt, env }).status, 0);
  assert.equal(runHook('claude', postPayload, { cwd: wt, env }).status, 0);

  const rows = rowsOf(bank, proj);
  const dispatches = rows.filter(r => r.action === 'dispatch' && r.meta?.child_session === child);
  assert.equal(dispatches.length, 1, 'one dispatch row');
  assert.deepEqual(
    [dispatches[0].role, dispatches[0].meta?.model, dispatches[0].meta?.resolved_model, dispatches[0].meta?.effort],
    ['reviewer', 'sonnet', 'role-strong', 'high'],
  );
  const dones = rows.filter(r => r.action === 'unit:done' && r.meta?.child_session === child);
  assert.equal(dones.length, 1, 'one unit:done row');
  assert.equal(dones[0].role, 'reviewer');
  const reviews = rows.filter(r => r.action === 'review' && r.meta?.via === 'subagent' && r.meta?.child_session === child);
  assert.equal(reviews.length, 1, 'one review row');
  assert.equal(reviews[0].role, 'reviewer');
  assert.equal(reviews[0].meta?.verdict, 'APPROVE');
});

test('a worker-start reported more than once with the same dispatch id records one dispatch row', () => {
  const { bank, repo, wt, proj, env } = makeSandbox();
  const payload = {
    hook_event_name: 'PostToolUse',
    session_id: 'disp-dup-start',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: `orca orchestration worker-start --agent claude --worktree path:${wt} --spec "Read prompts/agents/implementer.md and act as that role." --json` },
    tool_response: { stdout: JSON.stringify({ result: { dispatchId: 'ctx_dup_1', terminal: 'term_dup_1' } }) },
  };
  for (const _ of [0, 1, 2]) {
    const r = runHook('claude', payload, { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr);
  }
  const dispatches = rowsOf(bank, proj).filter(r => r.action === 'dispatch');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].meta?.dispatch_id, 'ctx_dup_1');
});
