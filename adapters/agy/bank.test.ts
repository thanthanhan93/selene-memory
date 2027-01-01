import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { mkrepo, put, tmp } from '../../bin/testkit.ts';
import { readRoleEntry, writeRoleEntry } from '../../bin/entity/role-map.ts';
import { ledgerSandbox, readLedger } from '../test-helpers.ts';

// adapters/agy/fixtures has no recorded PreInvocation, PostToolUse invoke_subagent, or child Stop transcripts; the events and transcripts here follow the agy hook input and transcript shapes.

const ADAPTER = fileURLToPath(new URL('./bank.ts', import.meta.url));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fixture = (name: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
  return isRecord(parsed) ? parsed : {};
};
const injectText = (out: string): string => {
  const parsed: unknown = JSON.parse(out);
  const steps = isRecord(parsed) && Array.isArray(parsed.injectSteps) ? parsed.injectSteps : [];
  return steps.map(s => {
    const msg = isRecord(s) ? s.systemMessage : undefined;
    return isRecord(msg) && typeof msg.systemMessage === 'string' ? msg.systemMessage : '';
  }).join('\n');
};

const invoke = (bank: string, event: unknown, env: NodeJS.ProcessEnv, cwd: string): Promise<string> => new Promise((ok, no) => {
  const c = execFile(process.execPath, [ADAPTER], {
    cwd,
    env: { ...env, MEMORY_BANK: bank },
    encoding: 'utf8',
    timeout: Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || 15000,
  }, (e, stdout, stderr) => {
    if (e) return no(new Error(`exit ${e.code}: ${stderr || e.message}`));
    ok(stdout);
  });
  c.stdin?.on('error', () => {});
  c.stdin?.end(JSON.stringify(event));
});

const fakeBin = () => {
  const dir = tmp('agy-bin-');
  writeFileSync(join(dir, 'orca'), '#!/bin/sh\nexit 1\n');
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'orca'), 0o755);
  chmodSync(join(dir, 'gh'), 0o755);
  return dir;
};

test('top-level Stop: a reviewer session records one review with meta.via session', async () => {
  const { root, bank, wt, proj, env } = ledgerSandbox('agy-stop-');
  writeRoleEntry('term_rev_agy', 'reviewer', { bank });
  const dir = join(root, 'transcript');
  mkdirSync(dir, { recursive: true });
  const tr = join(dir, 'transcript_full.jsonl');
  writeFileSync(tr, JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222' }) + '\n');
  const event = {
    ...fixture('Stop'),
    conversationId: 'conv-agy-rev-1',
    cwd: wt,
    transcriptPath: tr,
    artifactDirectoryPath: dirname(tr),
    lastUserInput: 'Reply with your review.',
    continuationActive: false,
    hookEventName: 'Stop',
  };
  const out = await invoke(bank, event, { ...env, ORCA_TERMINAL_HANDLE: 'term_rev_agy' }, wt);
  assert.equal(out, '');
  const rows = readLedger(bank, proj).filter(r => r.action === 'review');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cli, 'agy');
  assert.equal(rows[0].session, 'conv-agy-rev-1');
  assert.equal(rows[0].role, 'reviewer');
  assert.equal(rows[0].meta?.via, 'session');
  assert.equal(rows[0].meta?.child_session, null);
  assert.equal(rows[0].meta?.dispatch_id, null);
  assert.equal(rows[0].meta?.verdict, 'APPROVE');
  assert.equal(rows[0].meta?.range, '1111111..2222222');
});

test('SessionStart: a main session injects glossary, inbox, protocol and guide as injectSteps', async () => {
  const repo = mkrepo('agy-start');
  const bank = join(tmp('agy-start-'), 'bank');
  put(bank, 'me.md', '## Replies\n- REPLIES_WORD\n\n## Before acting\n- BEFORE_ACTING_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_WORD\n');
  put(bank, 'groups/cds/inbox.jsonl', JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_WORD' }) + '\n');
  const bin = fakeBin();
  const env = { ...process.env, HOME: join(tmp('agy-start-home-'), 'home'), PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_LAUNCH: '', ORCA_AGENT_SESSION_ID: '' };
  const text = injectText(await invoke(bank, { ...fixture('SessionStart'), cwd: repo }, env, repo));
  assert.match(text, /REPLIES_WORD/);
  assert.match(text, /INBOX_WORD/);
  assert.match(text, /# Group memory protocol/);
  assert.match(text, /GUIDE_WORD/);
});

test('SessionStart: SELENE_LEARN_AGY=1 adds nothing while a normal main session still injects context', async () => {
  const repo = mkrepo('agy-learn-signal');
  const bank = join(tmp('agy-learn-signal-'), 'bank');
  put(bank, 'me.md', '## Replies\n- LEARN_SIGNAL_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- LEARN_SIGNAL_GUIDE\n');
  const bin = fakeBin();
  const env = { ...process.env, HOME: join(tmp('agy-learn-signal-home-'), 'home'), PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_LAUNCH: '', ORCA_AGENT_SESSION_ID: '' };
  const event = { ...fixture('SessionStart'), cwd: repo };
  const quiet = await invoke(bank, event, { ...env, SELENE_LEARN_AGY: '1' }, repo);
  assert.equal(quiet, '');
  const normal = await invoke(bank, event, { ...env, SELENE_LEARN_AGY: '' }, repo);
  assert.match(injectText(normal), /LEARN_SIGNAL_WORD/);
  assert.match(injectText(normal), /LEARN_SIGNAL_GUIDE/);
});

test('SessionStart: a child session runs subagent-start guards and injects the read-cap notice', async () => {
  const repo = mkrepo('agy-child-start');
  const bank = join(tmp('agy-child-start-'), 'bank');
  put(bank, 'me.md', '## Replies\n- CHILD_REPLIES_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- CHILD_GUIDE_WORD\n');
  const agyHome = tmp('agy-child-home-');
  const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, agent_name TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('child-conv-1', 'parent-conv-1', 'research');
  db.close();
  const bin = fakeBin();
  const env = {
    ...process.env,
    HOME: join(tmp('agy-child-os-home-'), 'home'),
    BANK_AGY_DIR: agyHome,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: '',
    ORCA_AGENT_LAUNCH: '',
    ORCA_AGENT_SESSION_ID: '',
  };
  const event = {
    ...fixture('SessionStart'),
    conversationId: 'child-conv-1',
    cwd: repo,
    lastUserInput: '',
  };
  const text = injectText(await invoke(bank, event, env, repo));
  assert.match(text, /CHILD_GUIDE_WORD/);
  assert.match(text, /read-call budget/i);
  assert.match(text, /Budget: 50 read calls .*subagent type research/);
});

test('PostToolUse for gh pr create carries no stdout and writes no false pr:open row', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('agy-pr-open-');
  const event = {
    hookEventName: 'PostToolUse',
    conversationId: 'conv-agy-pr-1',
    cwd: wt,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'gh pr create --title "feat: demo" --body "ok"' },
    },
  };
  const out = await invoke(bank, event, env, wt);
  assert.equal(out, '{}');
  const prRows = readLedger(bank, proj).filter(r => r.action === 'pr:open');
  assert.equal(prRows.length, 0);
});

test('PreInvocation: a /lead kickoff records one lead row with cli, actor, session, item and role-map entry', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('agy-lead-');
  const handle = 'term_agy_lead_1';
  const kickoff = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  const event = {
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    conversationId: 'conv-agy-lead-1',
    cwd: wt,
    lastUserInput: kickoff,
    continuationActive: false,
  };
  const runEnv = { ...env, ORCA_TERMINAL_HANDLE: handle };
  await invoke(bank, event, runEnv, wt);
  await invoke(bank, event, runEnv, wt);
  const leads = readLedger(bank, proj).filter(r => r.action === 'lead');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].cli, 'agy');
  assert.equal(leads[0].actor, handle);
  assert.equal(leads[0].session, 'conv-agy-lead-1');
  assert.equal(leads[0].role, 'lead');
  assert.equal(leads[0].item, 'feat-ledger');
  assert.equal(leads[0].detail, 'via=prompt');
  assert.deepEqual(leads[0].meta, { via: 'prompt' });
  assert.equal(readRoleEntry(handle, bank)?.role, 'lead');
  assert.equal(readRoleEntry(handle, bank)?.item, 'feat-ledger');
});

test('bot worker-start in script, loop and background forms plus /lead prompt records exactly one lead row', async () => {
  const kickoff = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  for (const form of ['script', 'loop', 'background']) {
    const { root, bank, bin, wt, proj, env } = ledgerSandbox(`agy-lead-${form}-`);
    const handle = `term_agy_lead_${form}`;
    const botConv = `conv-agy-bot-${form}`;
    const leadConv = `conv-agy-lead-${form}`;
    const dispatchId = `ctx_agy_${form}`;
    writeFileSync(join(bin, 'orca'), [
      '#!/bin/sh',
      'if [ "$1" = "orchestration" ] && [ "$2" = "worker-list" ]; then',
      `  printf '%s' '${JSON.stringify({ ok: true, result: { workers: [{ dispatchId, state: 'ready', liveness: 'live', workspace: `w::${wt}`, terminal: handle }] } })}'`,
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n'));
    chmodSync(join(bin, 'orca'), 0o755);
    const workerStart = `orca orchestration worker-start --agent claude --worktree path:${wt} --spec ${JSON.stringify(kickoff)} --terminal ${handle} --json`;
    const scriptFile = join(root, 'start-lead.sh');
    writeFileSync(scriptFile, `#!/bin/sh\n${workerStart}\n`);
    const command = form === 'script' ? `sh ${scriptFile}` : form === 'loop' ? `for i in 1; do ${workerStart}; done` : `${workerStart} &`;
    const runEnv = { ...env, ORCA_TERMINAL_HANDLE: handle };
    await invoke(bank, {
      hookEventName: 'PostToolUse',
      conversationId: botConv,
      cwd: wt,
      toolCall: { name: 'run_command', args: { CommandLine: command } },
    }, runEnv, wt);
    assert.equal(readLedger(bank, proj).filter(r => r.action === 'lead').length, 0, `${form}: worker-start writes no lead row`);
    await invoke(bank, {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: leadConv,
      cwd: wt,
      lastUserInput: kickoff,
      continuationActive: false,
    }, runEnv, wt);
    const rows = readLedger(bank, proj);
    const leads = rows.filter(r => r.action === 'lead');
    assert.equal(leads.length, 1, form);
    assert.equal(leads[0].cli, 'agy', form);
    assert.equal(leads[0].actor, handle, form);
    assert.equal(leads[0].session, leadConv, form);
    assert.equal(leads[0].role, 'lead', form);
    assert.equal(leads[0].item, 'feat-ledger', form);
    assert.equal(leads[0].detail, 'via=prompt', form);
    assert.deepEqual(leads[0].meta, { via: 'prompt' }, form);
    const dispatchRows = rows.filter(r => r.action === 'dispatch');
    assert.equal(dispatchRows.length, form === 'script' ? 0 : 1, form);
    assert.ok(dispatchRows.every(r => r.role === 'lead'), form);
    assert.equal(readRoleEntry(handle, bank)?.role, 'lead', form);
    assert.equal(readRoleEntry(handle, bank)?.item, 'feat-ledger', form);
  }
});

test('PostToolUse invoke_subagent without a model records inherit', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('agy-model-');
  const event = {
    hookEventName: 'PostToolUse',
    conversationId: 'conv-agy-model-1',
    cwd: wt,
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Prompt: 'Read prompts/agents/reviewer.md and act as that role.' },
    },
  };
  await invoke(bank, event, env, wt);
  const dispatches = readLedger(bank, proj).filter(r => r.action === 'dispatch');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].role, 'reviewer');
  assert.equal(dispatches[0].meta?.model, 'inherit');
  assert.match(dispatches[0].detail, /model=inherit/);
});

function putChildTranscript(agyHome: string, childId: string, prompt: string, report: string) {
  const dir = join(agyHome, 'brain', childId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');
  const message = {
    step_index: 0,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    created_at: '2026-12-26T10:00:00Z',
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-26T10:00:00Z sender=parent-conv-1 priority=MESSAGE_PRIORITY_HIGH content=${prompt}\n</SYSTEM_MESSAGE>`,
  };
  const reply = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T10:00:05Z', content: report };
  writeFileSync(file, `${JSON.stringify(message)}\n${JSON.stringify(reply)}\n`);
  return { file, dir };
}

async function runConcurrentAgySubagents(order: 'researcher-first' | 'reviewer-first') {
  const { bank, wt, proj, env } = ledgerSandbox(`agy-concurrent-${order}-`);
  const agyHome = tmp('agy-concurrent-home-');
  const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, agent_name TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('child-res-1', 'parent-conv-1', 'research');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('child-rev-1', 'parent-conv-1', 'review');
  db.close();
  const researcherPrompt = 'Read prompts/agents/reviewer.md for context. Read prompts/agents/researcher.md and act as that role.';
  const reviewerPrompt = 'Read prompts/agents/researcher.md for context. Read prompts/agents/reviewer.md and act as that role.';
  const researcher = putChildTranscript(agyHome, 'child-res-1', researcherPrompt, 'Research done.');
  const reviewer = putChildTranscript(agyHome, 'child-rev-1', reviewerPrompt, 'VERDICT: APPROVE\nREVIEWED: 1111111..2222222');
  const runEnv = { ...env, BANK_AGY_DIR: agyHome };
  for (const prompt of [researcherPrompt, reviewerPrompt]) {
    await invoke(bank, {
      hookEventName: 'PostToolUse',
      conversationId: 'parent-conv-1',
      cwd: wt,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: prompt } },
    }, runEnv, wt);
  }
  const stop = ({ file, dir }: { file: string; dir: string }, childId: string) => invoke(bank, {
    hookEventName: 'Stop',
    conversationId: childId,
    cwd: wt,
    transcriptPath: file,
    artifactDirectoryPath: dir,
    lastUserInput: '',
    continuationActive: false,
  }, runEnv, wt);
  if (order === 'researcher-first') {
    await stop(researcher, 'child-res-1');
    await stop(reviewer, 'child-rev-1');
  } else {
    await stop(reviewer, 'child-rev-1');
    await stop(researcher, 'child-res-1');
  }
  return readLedger(bank, proj);
}

test('agy concurrent researcher and reviewer subagents ending in either order keep own prompt roles and write one review', async () => {
  for (const order of ['researcher-first', 'reviewer-first'] as const) {
    const rows = await runConcurrentAgySubagents(order);
    const dispatches = rows.filter(r => r.action === 'dispatch');
    assert.deepEqual(dispatches.map(r => r.role).sort(), ['researcher', 'reviewer'], order);
    assert.ok(dispatches.every(r => r.meta?.model === 'inherit'), order);
    const done = rows.filter(r => r.action === 'unit:done');
    assert.equal(done.length, 2, order);
    const roleByChild = Object.fromEntries(done.map(r => [r.meta?.child_session, r.role]));
    assert.deepEqual(roleByChild, { 'child-res-1': 'researcher', 'child-rev-1': 'reviewer' }, order);
    const reviews = rows.filter(r => r.action === 'review');
    assert.equal(reviews.length, 1, order);
    assert.equal(reviews[0].role, 'reviewer', order);
    assert.equal(reviews[0].meta?.child_session, 'child-rev-1', order);
    assert.equal(reviews[0].meta?.verdict, 'APPROVE', order);
  }
});

test('PreInvocation: a top-level worker gets its first worker handoff mid-turn; a real subagent is skipped', async () => {
  const repo = mkrepo('agy-worker-ctx');
  const bank = join(tmp('agy-worker-ctx-'), 'bank');
  put(bank, 'me.md', '## Replies\n- REPLIES_WORD\n\n## Before acting\n- BEFORE_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  const agyHome = tmp('agy-worker-ctx-home-');
  const db = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, agent_name TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('conv-worker-ctx', null, 'implementer');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('conv-sub-ctx', 'parent-conv-ctx', 'research');
  db.close();
  const handle = `term_agy_worker_ctx_${process.pid}`;
  const bin = join(tmp('agy-worker-ctx-bin-'), 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(bin, 'orca.log');
  writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nprintf '%s\\n' '${JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'dispatched', agentTerminalHandle: handle }] } })}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: join(tmp('agy-worker-ctx-os-'), 'home'),
    BANK_AGY_DIR: agyHome,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: handle,
    ORCA_AGENT_LAUNCH: '',
    ORCA_AGENT_SESSION_ID: '',
    BANK_DISPATCH: '',
  };
  const trDir = join(agyHome, 'brain', 'conv-worker-ctx', '.system_generated', 'logs');
  mkdirSync(trDir, { recursive: true });
  const tr = join(trDir, 'transcript.jsonl');
  const writeTokens = (tok: number) => writeFileSync(tr, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), input_tokens: 1000, cache_read_tokens: tok - 1000 }) + '\n');
  writeTokens(1000);
  const markerFiles = (id: string) => {
    const san = id.replace(/\W/g, '');
    return [join(tmpdir(), `bank-ctx-guard-${san}`), join(tmpdir(), `bank-ctx-dispatch-${san}`), join(tmpdir(), `bank-turns-${san}`)];
  };
  const clean = (id: string) => { for (const f of markerFiles(id)) rmSync(f, { force: true }); };
  const event = (conversationId: string, invocationNum: number) => ({
    hookEventName: 'PreInvocation',
    invocationNum,
    conversationId,
    cwd: repo,
    transcriptPath: tr,
    artifactDirectoryPath: trDir,
    lastUserInput: '',
    continuationActive: false,
  });
  try {
    const startOut = await invoke(bank, event('conv-worker-ctx', 0), env, repo);
    assert.equal(startOut.trim(), '', 'a worker below the limit gets no handoff at turn start');
    writeTokens(225000);
    const mid = injectText(await invoke(bank, event('conv-worker-ctx', 1), env, repo));
    assert.match(mid, /past the worker limit\. HANDOFF REQUIRED/);
    assert.match(mid, /\.bank-handoff\.md/);
    const again = await invoke(bank, event('conv-worker-ctx', 2), env, repo);
    assert.equal(again, '', 'worker mid-turn after the warning repeats nothing');
    rmSync(log, { force: true });
    for (const invocationNum of [0, 1]) {
      const subOut = await invoke(bank, event('conv-sub-ctx', invocationNum), env, repo);
      assert.doesNotMatch(subOut, /past the worker limit|HANDOFF REQUIRED/, `subagent invocationNum ${invocationNum} is skipped`);
    }
    assert.equal(existsSync(log), false, 'subagent asks Orca nothing');
  } finally {
    for (const id of ['conv-worker-ctx', 'conv-sub-ctx']) clean(id);
  }
});

test('PreInvocation: a dispatched agy worker with no conversation summary database still reaches context-check', async () => {
  const repo = mkrepo('agy-worker-nodb');
  const bank = join(tmp('agy-worker-nodb-'), 'bank');
  put(bank, 'me.md', '## Replies\n- REPLIES_WORD\n\n## Before acting\n- BEFORE_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  const agyHome = tmp('agy-worker-nodb-home-');
  const handle = `term_agy_worker_nodb_${process.pid}`;
  const bin = join(tmp('agy-worker-nodb-bin-'), 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(tmp('agy-worker-nodb-log-'), 'orca.log');
  writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nprintf '%s\\n' '${JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'dispatched', agentTerminalHandle: handle }] } })}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: join(tmp('agy-worker-nodb-os-'), 'home'),
    BANK_AGY_DIR: agyHome,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: handle,
    ORCA_AGENT_LAUNCH: '',
    ORCA_AGENT_SESSION_ID: '',
    BANK_DISPATCH: '',
  };
  const trDir = join(agyHome, 'brain', 'conv-worker-nodb', '.system_generated', 'logs');
  mkdirSync(trDir, { recursive: true });
  const tr = join(trDir, 'transcript.jsonl');
  writeFileSync(tr, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), input_tokens: 1000, cache_read_tokens: 224000 }) + '\n');
  const markerFiles = (id: string) => {
    const san = id.replace(/\W/g, '');
    return [join(tmpdir(), `bank-ctx-guard-${san}`), join(tmpdir(), `bank-ctx-dispatch-${san}`), join(tmpdir(), `bank-turns-${san}`)];
  };
  try {
    const out = injectText(await invoke(bank, {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-worker-nodb',
      cwd: repo,
      transcriptPath: tr,
      artifactDirectoryPath: trDir,
      lastUserInput: '',
      continuationActive: false,
    }, env, repo));
    assert.match(out, /past the worker limit\. HANDOFF REQUIRED/);
    assert.match(out, /\.bank-handoff\.md/);
  } finally {
    for (const f of markerFiles('conv-worker-nodb')) rmSync(f, { force: true });
  }
});
