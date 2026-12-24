import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmp } from '../testkit.mjs';
import { readOwnerMessages } from './owner-messages.mjs';

const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const untilMs = T0 + 3600000;
const repo = '/repo';

test('Claude transcript returns owner words and pasted text, strips Orca notes, drops tool output, agent mail and worker_done', () => {
  const base = tmp('owner-msg-claude-');
  const root = join(base, 'projects');
  const dir = join(root, 'p');
  mkdirSync(dir, { recursive: true });
  const records = [
    { type: 'assistant', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, message: { content: 'assistant says before' } },
    { type: 'user', timestamp: new Date(T0 - 4000).toISOString(), cwd: repo, message: { content: [{ type: 'tool_result', content: 'tool output' }] } },
    { type: 'user', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo, message: { content: '[Request from bot]\nplease do x' } },
    { type: 'user', timestamp: new Date(T0 - 2500).toISOString(), cwd: repo, message: { content: 'worker_done id=1' } },
    { type: 'user', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo, message: { content: '[Orca: msg from bot]\nowner fix this' } },
    { type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo, message: { content: 'owner second words' } },
    { type: 'user', timestamp: new Date(T0 - 500).toISOString(), cwd: repo, message: { content: [{ type: 'text', text: 'pasted claude line one\npasted claude line two' }] } },
  ];
  writeFileSync(join(dir, 's.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [root],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
  });
  assert.deepEqual(msgs.map(m => m.msg), ['owner fix this', 'owner second words', 'pasted claude line one\npasted claude line two']);
  assert.deepEqual(msgs.map(m => m.n), [1, 2, 3]);
  assert.deepEqual(msgs.map(m => m.cli), ['claude', 'claude', 'claude']);
  assert.deepEqual(msgs.map(m => m.cwd), [repo, repo, repo]);
  assert.equal(msgs[0].before, 'assistant says before');
  assert.equal(msgs[1].before, 'assistant says before');
  assert.equal(msgs[2].before, 'assistant says before');
});

test('Orca Claude profiles are read from ORCA_USER_DATA_PATH and from the Mac layout fallback', () => {
  const base = tmp('owner-msg-orca-');
  const profile = name => join(name, 'home', 'projects', 'p');
  const seed = dir => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's.jsonl'), JSON.stringify({
      type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo, message: { content: 'owner orca words' },
    }) + '\n');
  };
  const data = join(base, 'orca-data');
  const dataProjects = profile(join(data, 'claude-profiles', 'work'));
  seed(dataProjects);
  const macHome = join(base, 'mac-home');
  const macProjects = profile(join(macHome, 'Library', 'Application Support', 'orca', 'claude-profiles', 'work'));
  seed(macProjects);
  const saved = process.env.ORCA_USER_DATA_PATH;
  try {
    process.env.ORCA_USER_DATA_PATH = data;
    const opts = {
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
    };
    assert.deepEqual(readOwnerMessages({ ...opts, home: join(base, 'unused-home') }).map(m => m.msg), ['owner orca words']);
    process.env.ORCA_USER_DATA_PATH = join(base, 'no-profiles');
    assert.deepEqual(readOwnerMessages({ ...opts, home: macHome }).map(m => m.msg), ['owner orca words']);
  } finally {
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('opencode database returns owner words and pasted text, drops tool output, agent mail and worker_done', () => {
  const base = tmp('owner-msg-opencode-');
  const dbPath = join(base, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  const insertSession = db.prepare('insert into session_v2 values (?,?,?,?)');
  const insertMsg = db.prepare('insert into session_message values (?,?,?,?,?)');
  insertSession.run('ses_1', repo, null, 1000);
  insertMsg.run('m1', 'ses_1', 'assistant', T0 - 5000, JSON.stringify({ text: 'assistant says before' }));
  insertMsg.run('m2', 'ses_1', 'user', T0 - 4000, JSON.stringify({ content: [{ type: 'tool_result', content: 'tool output' }] }));
  insertMsg.run('m3', 'ses_1', 'user', T0 - 3000, JSON.stringify({ text: '[Request from bot]\nplease do x' }));
  insertMsg.run('m4', 'ses_1', 'user', T0 - 2500, JSON.stringify({ text: 'worker_done id=1' }));
  insertMsg.run('m5', 'ses_1', 'user', T0 - 2000, JSON.stringify({ text: '[Orca: bot note]\nowner fix opencode' }));
  insertMsg.run('m6', 'ses_1', 'user', T0 - 1000, JSON.stringify({ text: 'owner second opencode words' }));
  insertMsg.run('m7', 'ses_1', 'user', T0 - 500, JSON.stringify({ content: [{ type: 'text', text: 'pasted opencode line one\npasted opencode line two' }] }));
  db.close();
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: dbPath,
    agyDirPath: join(base, 'none-agy'),
  });
  assert.deepEqual(msgs.map(m => m.msg), ['owner fix opencode', 'owner second opencode words', 'pasted opencode line one\npasted opencode line two']);
  assert.deepEqual(msgs.map(m => m.n), [1, 2, 3]);
  assert.deepEqual(msgs.map(m => m.cli), ['opencode', 'opencode', 'opencode']);
  assert.deepEqual(msgs.map(m => m.cwd), [repo, repo, repo]);
  assert.equal(msgs[0].before, 'assistant says before');
  assert.equal(msgs[1].before, 'assistant says before');
  assert.equal(msgs[2].before, 'assistant says before');
});

test('agy transcript returns owner words and pasted text, drops tool output, agent mail and worker_done', () => {
  const base = tmp('owner-msg-agy-');
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('c1', JSON.stringify([repo]), '');
  db.close();
  const logs = join(agy, 'brain', 'c1', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const records = [
    { type: 'PLANNER_RESPONSE', created_at: new Date(T0 - 5000).toISOString(), content: 'assistant says before' },
    { type: 'TOOL_RESPONSE', created_at: new Date(T0 - 4000).toISOString(), content: 'tool output' },
    { type: 'USER_INPUT', created_at: new Date(T0 - 3000).toISOString(), content: '<USER_REQUEST>[Request from bot]\nplease do x</USER_REQUEST>' },
    { type: 'USER_INPUT', created_at: new Date(T0 - 2500).toISOString(), content: '<USER_REQUEST>worker_done id=1</USER_REQUEST>' },
    { type: 'USER_INPUT', created_at: new Date(T0 - 2000).toISOString(), content: '<USER_REQUEST>[Orca: note] owner fix agy</USER_REQUEST>' },
    { type: 'USER_INPUT', created_at: new Date(T0 - 1000).toISOString(), content: '<USER_REQUEST>owner second agy words</USER_REQUEST>' },
    { type: 'USER_INPUT', created_at: new Date(T0 - 500).toISOString(), content: '<USER_REQUEST>pasted agy line one\npasted agy line two</USER_REQUEST>' },
  ];
  writeFileSync(join(logs, 'transcript.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agy,
  });
  assert.deepEqual(msgs.map(m => m.msg), ['owner fix agy', 'owner second agy words', 'pasted agy line one\npasted agy line two']);
  assert.deepEqual(msgs.map(m => m.n), [1, 2, 3]);
  assert.deepEqual(msgs.map(m => m.cli), ['agy', 'agy', 'agy']);
  assert.deepEqual(msgs.map(m => m.cwd), [repo, repo, repo]);
  assert.equal(msgs[0].before, 'assistant says before');
  assert.equal(msgs[1].before, 'assistant says before');
  assert.equal(msgs[2].before, 'assistant says before');
});
