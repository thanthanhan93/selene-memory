import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { mkrepo, put, tmp } from '../../bin/testkit.mjs';
import { writeRoleEntry } from '../../bin/entity/role-map.mjs';
import { ledgerSandbox, readLedger } from '../test-helpers.mjs';

const ADAPTER = fileURLToPath(new URL('./bank.mjs', import.meta.url));
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

const invoke = (bank, event, env, cwd) => new Promise((ok, no) => {
  const c = execFile(process.execPath, [ADAPTER], {
    cwd,
    env: { ...env, MEMORY_BANK: bank },
    encoding: 'utf8',
    timeout: Number(process.env.BANK_ADAPTER_TIMEOUT_MS) || 15000,
  }, (e, stdout, stderr) => {
    if (e) return no(new Error(`exit ${e.code}: ${stderr || e.message}`));
    ok(stdout);
  });
  c.stdin.on('error', () => {});
  c.stdin.end(JSON.stringify(event));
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
  assert.equal(rows[0].meta.via, 'session');
  assert.equal(rows[0].meta.child_session, null);
  assert.equal(rows[0].meta.dispatch_id, null);
  assert.equal(rows[0].meta.verdict, 'APPROVE');
  assert.equal(rows[0].meta.range, '1111111..2222222');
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
  const out = JSON.parse(await invoke(bank, { ...fixture('SessionStart'), cwd: repo }, env, repo));
  const text = out.injectSteps.map(s => s.systemMessage.systemMessage).join('\n');
  assert.match(text, /REPLIES_WORD/);
  assert.match(text, /INBOX_WORD/);
  assert.match(text, /# Group memory protocol/);
  assert.match(text, /GUIDE_WORD/);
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
  const out = JSON.parse(await invoke(bank, event, env, repo));
  const text = out.injectSteps.map(s => s.systemMessage.systemMessage).join('\n');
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
