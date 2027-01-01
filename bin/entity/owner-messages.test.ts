import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmp } from '../testkit.ts';
import { readOwnerMessages } from './owner-messages.ts';

const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const untilMs = T0 + 3600000;
const repo = '/repo';

function claudeRoot(base: string, records: unknown[]): string {
  const root = join(base, 'projects');
  const dir = join(root, 'p');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 's.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return root;
}

function readClaudeRecords(base: string, records: unknown[]): ReturnType<typeof readOwnerMessages> {
  return readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [claudeRoot(base, records)],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
  });
}

function opencodeDbWith(base: string, text: string, ms: number): string {
  const dbPath = join(base, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_1', repo, null, 1000);
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m1', 'ses_1', 'user', ms, JSON.stringify({ text }));
  db.close();
  return dbPath;
}

function agyDirWith(base: string, text: string, ms: number): string {
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('c1', JSON.stringify([repo]), '');
  db.close();
  const logs = join(agy, 'brain', 'c1', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT', created_at: new Date(ms).toISOString(), content: `<USER_REQUEST>${text}</USER_REQUEST>`,
  }) + '\n');
  return agy;
}

function messagesOnEveryCli(text: string, ms: number = T0 - 1000) {
  const base = tmp('owner-msg-cli-');
  const stamp = new Date(ms).toISOString();
  const claude = readClaudeRecords(base, [{ type: 'user', timestamp: stamp, cwd: repo, message: { content: text } }]).map(m => m.msg);
  const opencode = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: opencodeDbWith(base, text, ms),
    agyDirPath: join(base, 'none-agy'),
  }).map(m => m.msg);
  const agy = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agyDirWith(base, text, ms),
  }).map(m => m.msg);
  return { claude, opencode, agy };
}

function assertEveryCli(text: string, expected: string[]) {
  assert.deepEqual(messagesOnEveryCli(text), { claude: expected, opencode: expected, agy: expected });
}

const ORCA_NOTE_BLOCK = '[Orca: synthetic note]\n<<<\nquoted synthetic block\n>>>';
const MEMORY_CHANGE_BLOCK = '[Your MEMORY.md changed; this replaces your earlier memory. The files below were changed.]\nAdded:\n<<<\n- synthetic added line\n>>>\nRemoved:\n<<<\n- synthetic removed line\n>>>\nChanged:\n<<<\n- synthetic changed line\n>>>\nNew:\n<<<\n- synthetic new line\n>>>\nDeleted:\n<<<\n- synthetic deleted line\n>>>';
const MEMORY_TOPIC_BLOCK = '[Your memory/ topic files changed; this replaces your earlier memory. The files below were changed.]\nChanged: notes/alpha.md, 2 lines\nAdded: notes/beta.md, 1 line\nDeleted: notes/gamma.md\nNew: notes/delta.md, 3 lines';
const SOUL_BODY = '# Voice\nplain synthetic soul text';
const SOUL_BLOCK = `[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n${SOUL_BODY}`;
const SPECIAL_NOTE_BLOCK = '[Orca: `git status` note with [tag] and <2> items]\n<<<\nquoted special block\n>>>';
const STACKED_ORCA = [ORCA_NOTE_BLOCK, MEMORY_CHANGE_BLOCK, MEMORY_TOPIC_BLOCK, SOUL_BLOCK, SPECIAL_NOTE_BLOCK].join('\n\n');

test('Claude transcript returns owner words and pasted text, strips Orca notes, drops tool output, agent mail and worker_done', () => {
  const base = tmp('owner-msg-claude-');
  const root = join(base, 'projects');
  const dir = join(root, 'p');
  mkdirSync(dir, { recursive: true });
  const records = [
    { type: 'assistant', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, message: { content: 'assistant says before' } },
    { type: 'assistant', timestamp: new Date(T0 - 4500).toISOString(), cwd: repo, message: { content: ' \nNO_REPLY  ' } },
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
  const profile = (name: string) => join(name, 'home', 'projects', 'p');
  const seed = (dir: string) => {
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
      inGroup: (cwd: string) => cwd === repo,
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
  insertMsg.run('no-reply', 'ses_1', 'assistant', T0 - 4500, JSON.stringify({ text: ' \nNO_REPLY  ' }));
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
    { type: 'PLANNER_RESPONSE', created_at: new Date(T0 - 4500).toISOString(), content: ' \nNO_REPLY  ' },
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

test('Orca note followed by a quoted block is cut and owner words kept on every CLI', () => {
  assertEveryCli(`${ORCA_NOTE_BLOCK}\nowner note words`, ['owner note words']);
});

test('Orca MEMORY.md change blocks with labels are cut and owner words kept on every CLI', () => {
  assertEveryCli(`${MEMORY_CHANGE_BLOCK}\nowner memory words`, ['owner memory words']);
});

test('Orca memory topic labels are cut and owner words kept on every CLI', () => {
  assertEveryCli(`${MEMORY_TOPIC_BLOCK}\nowner topic words`, ['owner topic words']);
});

test('Orca notes with brackets, backticks and angle tags are cut and owner words kept on every CLI', () => {
  const notes = [
    '[Orca: keep [tag] inside]\n<<<\nquoted synthetic block\n>>>',
    '[Orca: run `git status` first]\n<<<\nquoted synthetic block\n>>>',
    '[Orca: <2> items pending]\n<<<\nquoted synthetic block\n>>>',
    '[Orca: `git status` with [tag] and <2> items]\n<<<\nquoted synthetic block\n>>>',
  ];
  for (const note of notes) assertEveryCli(`${note}\nowner special words`, ['owner special words']);
});

test('Orca SOUL.md block is cut with its body and only the owner sentence is kept on every CLI', () => {
  assertEveryCli(`${SOUL_BLOCK}\n\nowner soul words`, ['owner soul words']);
});

test('a SOUL.md block with no owner sentence yields no message on every CLI', () => {
  assertEveryCli(SOUL_BLOCK, []);
});

test('a multi-paragraph owner message after a SOUL.md block is kept whole on every CLI', () => {
  assertEveryCli(`${SOUL_BLOCK}\n\nowner first paragraph line one\nowner first paragraph line two\n\nowner second paragraph`, [
    'owner first paragraph line one\nowner first paragraph line two\n\nowner second paragraph',
  ]);
});

test('a plain-prose owner message after a plain-prose SOUL.md block is kept for the model', () => {
  const plain = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\nYou are a synthetic bot for my owner.\n\nPlease fix the login bug.';
  assertEveryCli(plain, ['Please fix the login bug.']);
});

test('an owner message ending in a Markdown list after a SOUL.md block is kept whole on every CLI', () => {
  assertEveryCli(`${SOUL_BLOCK}\n\nPlease fix these:\n\n- first item\n- second item`, ['Please fix these:\n\n- first item\n- second item']);
  assertEveryCli(`${SOUL_BLOCK}\n\n- only list item one\n- only list item two`, ['- only list item one\n- only list item two']);
});

test('machine paragraphs following a Markdown heading inside a SOUL.md block are not admitted as owner words', () => {
  const singleHeading = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nYou are a helpful synthetic bot.';
  assertEveryCli(singleHeading, []);
  const headingWithBullet = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nIntro paragraph.\n\n- bullet item';
  assertEveryCli(headingWithBullet, []);
  const headingTwoParas = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nFirst para.\n\nSecond SOUL para.';
  assertEveryCli(headingTwoParas, []);
  const multiHeading = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nYou are helpful.\n\n# Rules\n\nNever delete tickets.';
  assertEveryCli(multiHeading, []);
  assertEveryCli(`${multiHeading}\n\nowner words after headings`, []);
  const headingWithColonIntro = '[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nIntro:\n\n- bullet item';
  assertEveryCli(headingWithColonIntro, []);
  assertEveryCli(`${headingWithColonIntro}\n\nOwner words`, ['Owner words']);
  assertEveryCli(`${headingWithBullet}\n\nOwner words`, ['Owner words']);
  assertEveryCli('[Your SOUL.md was updated; this replaces your earlier SOUL.md. The content below is your new SOUL.md.]\n# Voice\n\nIntro.\n\nPlease fix:\n\n- a\n- b', ['Please fix:\n\n- a\n- b']);
});

test('stacked Orca blocks before owner words keep only the owner words on every CLI', () => {
  assertEveryCli(`${STACKED_ORCA}\n\nowner stacked words`, ['owner stacked words']);
});

test('a message holding only Orca blocks is dropped on every CLI', () => {
  assertEveryCli([ORCA_NOTE_BLOCK, MEMORY_CHANGE_BLOCK, MEMORY_TOPIC_BLOCK, SPECIAL_NOTE_BLOCK].join('\n\n'), []);
});

test('a message whose rest after Orca blocks is agent mail, an item notice, an automation run or worker_done is dropped on every CLI', () => {
  const rests = [
    '[Request from bot]\nplease do synthetic work',
    'You have 1 orchestration message. Run `orca orchestration inbox` to read it.',
    '[Orca sent this automation run. No person typed this message.]\nrun synthetic check',
    'worker_done id=1',
  ];
  for (const rest of rests) assertEveryCli(`${ORCA_NOTE_BLOCK}\n${MEMORY_CHANGE_BLOCK}\n\n${rest}`, []);
});

test('an Orca block whose end is uncertain is kept for the model instead of dropped', () => {
  const base = tmp('owner-msg-uncertain-');
  const input = '[Orca: synthetic note\n<<<\nnever closed';
  const msgs = readClaudeRecords(base, [{
    type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo, message: { content: input },
  }]);
  assert.deepEqual(msgs.map(m => m.msg), [input]);
});

test('Claude queued_command attachments with owner prompts are read once with last assistant text', () => {
  const base = tmp('owner-msg-queued-');
  const records = [
    { type: 'assistant', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, message: { content: 'assistant before queued' } },
    {
      type: 'attachment', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo,
      attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: 'queued synthetic string' },
    },
    {
      type: 'attachment', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo,
      attachment: {
        type: 'queued_command',
        origin: { kind: 'human' },
        prompt: [{ type: 'text', text: 'queued synthetic block one\nqueued synthetic block two' }],
      },
    },
  ];
  const msgs = readClaudeRecords(base, records);
  assert.deepEqual(msgs.map(m => m.msg), ['queued synthetic string', 'queued synthetic block one\nqueued synthetic block two']);
  assert.deepEqual(msgs.map(m => m.cli), ['claude', 'claude']);
  assert.equal(msgs[0].before, 'assistant before queued');
  assert.equal(msgs[1].before, 'assistant before queued');
});

test('Claude queued_command task notifications, agent mail and non-owner prompts stay out', () => {
  const base = tmp('owner-msg-queued-skip-');
  const records = [
    {
      type: 'attachment', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo,
      attachment: {
        type: 'queued_command',
        origin: { kind: 'task-notification', producer: 'session-task' },
        prompt: '<task-notification>\n<task-id>1</task-id>\n</task-notification>',
      },
    },
    {
      type: 'attachment', timestamp: new Date(T0 - 4000).toISOString(), cwd: repo,
      attachment: {
        type: 'queued_command',
        origin: { kind: 'peer', from: 'synthetic-agent' },
        prompt: '<agent-message from="synthetic-agent">synthetic agent mail</agent-message>',
      },
    },
    {
      type: 'attachment', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo,
      attachment: {
        type: 'queued_command',
        origin: { kind: 'coordinator' },
        prompt: 'You have 1 orchestration message. Run `orca orchestration inbox` to read it.',
      },
    },
    {
      type: 'attachment', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo,
      attachment: { type: 'queued_command', prompt: 'synthetic bot local prompt without human origin' },
    },
  ];
  assert.deepEqual(readClaudeRecords(base, records).map(m => m.msg), []);
});

test('Claude queued_command prompt also present as a user record is counted once', () => {
  const base = tmp('owner-msg-queued-dedupe-');
  const records = [
    { type: 'assistant', timestamp: new Date(T0 - 200000).toISOString(), cwd: repo, message: { content: 'assistant before both' } },
    {
      type: 'attachment', timestamp: new Date(T0 - 180000).toISOString(), cwd: repo,
      attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: 'duplicate synthetic owner words' },
    },
    {
      type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo,
      message: { content: `${ORCA_NOTE_BLOCK}\nduplicate synthetic owner words` },
    },
  ];
  const msgs = readClaudeRecords(base, records);
  assert.deepEqual(msgs.map(m => m.msg), ['duplicate synthetic owner words']);
  assert.equal(msgs[0].ms, T0 - 1000);
});

test('Claude slash command text after the wrapper is read as owner words', () => {
  const base = tmp('owner-msg-slash-');
  const records = [
    {
      type: 'user', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo,
      message: { content: '<command-name>/grilling</command-name>\n<command-message>grilling</command-message>\n<command-args>owner slash words</command-args>' },
    },
    {
      type: 'user', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo,
      message: { content: '<command-message>grilling</command-message> <command-name>/grilling</command-name> <command-args>spaced slash words</command-args>' },
    },
    {
      type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo,
      message: { content: '<command-name>/plan</command-name>\n<command-message>plan</command-message>\n<command-args>first slash line\nsecond slash line</command-args>' },
    },
  ];
  assert.deepEqual(readClaudeRecords(base, records).map(m => m.msg), ['owner slash words', 'spaced slash words', 'first slash line\nsecond slash line']);
});

test('Claude slash commands with no text are dropped', () => {
  const base = tmp('owner-msg-slash-empty-');
  const records = [
    {
      type: 'user', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo,
      message: { content: '<command-name>/grilling</command-name>\n<command-message>grilling</command-message>\n<command-args></command-args>' },
    },
    {
      type: 'user', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo,
      message: { content: '<command-name>/grilling</command-name>\n<command-message>grilling</command-message>\n<command-args>   \n </command-args>' },
    },
    {
      type: 'user', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo,
      message: { content: '<command-message>grilling</command-message>\n<command-name>/grilling</command-name>' },
    },
  ];
  assert.deepEqual(readClaudeRecords(base, records).map(m => m.msg), []);
});

test('pending retry entries with since keep older messages out of the window on claude, opencode and agy', () => {
  const base = tmp('owner-msg-retry-since-');
  const floorMs = T0 - 10_000;
  const oldMs = T0 - 50_000;
  const newMs = T0 - 5_000;

  const claudeDir = join(base, 'projects', 'p');
  mkdirSync(claudeDir, { recursive: true });
  const claudeFile = join(claudeDir, 's.jsonl');
  writeFileSync(claudeFile, [
    JSON.stringify({ type: 'user', timestamp: new Date(oldMs).toISOString(), cwd: repo, message: { content: 'ancient claude' } }),
    JSON.stringify({ type: 'user', timestamp: new Date(newMs).toISOString(), cwd: repo, message: { content: 'recent claude' } }),
    '{broken json',
  ].join('\n') + '\n');
  const claudeIssues = [];
  const claudeMsgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [join(base, 'projects')],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
    retry: [{ cli: 'claude', sid: claudeFile, cwd: repo, since: new Date(floorMs).toISOString() }],
    onIssue: i => claudeIssues.push(i),
  });
  assert.deepEqual(claudeMsgs.map(m => m.msg), ['recent claude']);
  assert.equal(claudeIssues.length, 1);

  const dbPath = join(base, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_r', repo, null, oldMs);
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m_old', 'ses_r', 'user', oldMs, JSON.stringify({ text: 'ancient opencode' }));
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m_new', 'ses_r', 'user', newMs, JSON.stringify({ text: 'recent opencode' }));
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m_bad', 'ses_r', 'user', newMs + 1, '{bad');
  db.close();
  const opencodeIssues = [];
  const opencodeMsgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [],
    opencodeDb: dbPath,
    agyDirPath: join(base, 'none-agy'),
    retry: [{ cli: 'opencode', sid: 'ses_r', cwd: repo, since: new Date(floorMs).toISOString() }],
    onIssue: i => opencodeIssues.push(i),
  });
  assert.deepEqual(opencodeMsgs.map(m => m.msg), ['recent opencode']);
  assert.equal(opencodeIssues.length, 1);

  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const agyDb = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  agyDb.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  agyDb.prepare('insert into conversation_summaries values (?,?,?)').run('c_r', JSON.stringify([repo]), '');
  agyDb.close();
  const logs = join(agy, 'brain', 'c_r', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', created_at: new Date(oldMs).toISOString(), content: '<USER_REQUEST>ancient agy</USER_REQUEST>' }),
    JSON.stringify({ type: 'USER_INPUT', created_at: new Date(newMs).toISOString(), content: '<USER_REQUEST>recent agy</USER_REQUEST>' }),
    '{broken agy',
  ].join('\n') + '\n');
  const agyIssues = [];
  const agyMsgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agy,
    retry: [{ cli: 'agy', sid: 'c_r', cwd: repo, since: new Date(floorMs).toISOString() }],
    onIssue: i => agyIssues.push(i),
  });
  assert.deepEqual(agyMsgs.map(m => m.msg), ['recent agy']);
  assert.equal(agyIssues.length, 1);
});

test('parseAgyCwd ignores empty workspace_uris silently and warns on broken JSON', () => {
  const base = tmp('owner-msg-agy-uris-');
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  const ins = db.prepare('insert into conversation_summaries values (?,?,?)');
  ins.run('c_empty', '', '');
  ins.run('c_null', null, '');
  ins.run('c_ws', '   ', '');
  ins.run('c_bad', '{bad', '');
  db.close();

  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const msgs = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      claudeRoots: [],
      opencodeDb: join(base, 'none.db'),
      agyDirPath: agy,
    });
    assert.deepEqual(msgs, []);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /agy workspace_uris/);
});

test('two distinct events with identical text in the same minute both survive', () => {
  const base = tmp('owner-msg-same-min-');
  const t1 = new Date(T0 - 20_000).toISOString();
  const t2 = new Date(T0 - 10_000).toISOString();
  const msgs = readClaudeRecords(base, [
    { type: 'user', uuid: 'u1', sessionId: 'ses-a', timestamp: t1, cwd: repo, message: { content: 'no' } },
    { type: 'user', uuid: 'u2', sessionId: 'ses-a', timestamp: t2, cwd: repo, message: { content: 'no' } },
  ]);
  assert.equal(msgs.length, 2);
  assert.deepEqual(msgs.map(m => m.sourceEventId), ['u1', 'u2']);
  assert.deepEqual(msgs.map(m => m.sourceId), ['claude:ses-a:u1', 'claude:ses-a:u2']);
  assert.deepEqual(msgs.map(m => m.msg), ['no', 'no']);
});

test('sourceEventId, session, cwd, before, and at (or null) are preserved across claude, opencode and agy', () => {
  const base = tmp('owner-msg-meta-');
  const stamp = new Date(T0 - 5000).toISOString();
  const claude = readClaudeRecords(base, [
    { type: 'assistant', timestamp: new Date(T0 - 6000).toISOString(), cwd: repo, message: { content: 'claude prior' } },
    { type: 'user', uuid: 'c-evt-1', sessionId: 'c-ses', timestamp: stamp, cwd: repo, origin: { kind: 'human' }, message: { content: 'skip' } },
    { type: 'user', uuid: 'c-evt-2', sessionId: 'c-ses', cwd: repo, message: { content: 'no timestamp' } },
  ]);
  assert.equal(claude.length, 2);
  const cTimed = claude.find(m => m.sourceEventId === 'c-evt-1');
  const cUntimed = claude.find(m => m.sourceEventId === 'c-evt-2');
  assert.ok(cTimed);
  assert.ok(cUntimed);
  assert.equal(cTimed.session, 'c-ses');
  assert.equal(cTimed.at, stamp);
  assert.equal(cTimed.before, 'claude prior');
  assert.equal(cTimed.provenance, 'owner');
  assert.equal(cTimed.provenanceReason, 'human_origin');
  assert.equal(cUntimed.at, null);
  assert.equal(cUntimed.cwd, repo);

  const opencodeDb = opencodeDbWith(base, 'opencode text', T0 - 5000);
  const opencode = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb,
    agyDirPath: join(base, 'none-agy'),
  });
  assert.equal(opencode.length, 1);
  assert.equal(opencode[0].sourceEventId, 'm1');
  assert.equal(opencode[0].session, 'ses_1');
  assert.equal(opencode[0].sourceId, 'opencode:ses_1:m1');
  assert.equal(opencode[0].at, stamp);

  const agy = join(base, 'agy-meta');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('agy-c1', JSON.stringify([repo]), '');
  db.close();
  const logs = join(agy, 'brain', 'agy-c1', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(T0 - 6000).toISOString(), content: 'agy prior' }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 7, created_at: stamp, content: '<USER_REQUEST>agy text</USER_REQUEST>' }),
  ].join('\n') + '\n');
  const agyMsgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agy,
  });
  assert.equal(agyMsgs.length, 1);
  assert.equal(agyMsgs[0].sourceEventId, 'step:7');
  assert.equal(agyMsgs[0].session, 'agy-c1');
  assert.equal(agyMsgs[0].sourceId, 'agy:agy-c1:step:7');
  assert.equal(agyMsgs[0].before, 'agy prior');
  assert.equal(agyMsgs[0].at, stamp);
});

test('machine dispatches are excluded per event while short owner follow-ups in the same session are kept', () => {
  const base = tmp('owner-msg-prov-');
  const msgs = readClaudeRecords(base, [
    { type: 'user', uuid: 'd1', sessionId: 'ses-mix', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, turnOrigin: 'coordinator', message: { content: 'dispatch body' } },
    { type: 'user', uuid: 'd2', sessionId: 'ses-mix', timestamp: new Date(T0 - 4000).toISOString(), cwd: repo, origin: { kind: 'automation' }, message: { content: 'automated body' } },
    { type: 'user', uuid: 'o1', sessionId: 'ses-mix', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo, origin: { kind: 'human' }, message: { content: 'no' } },
  ]);
  assert.deepEqual(msgs.map(m => m.sourceEventId), ['o1']);
  assert.deepEqual(msgs.map(m => m.msg), ['no']);
  assert.equal(msgs[0].provenance, 'owner');
});

test('untimed event in a recent file survives when sinceMs > 0 with at: null', () => {
  const base = tmp('owner-msg-untimed-since-');
  const root = claudeRoot(base, [
    { type: 'user', uuid: 'c-untimed', sessionId: 'c-ses', cwd: repo, message: { content: 'untimed recent message' } },
  ]);
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0 - 60000,
    untilMs,
    claudeRoots: [root],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
  });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].sourceEventId, 'c-untimed');
  assert.equal(msgs[0].at, null);
  assert.equal(msgs[0].msg, 'untimed recent message');
});

test('two Orca profiles linking their projects folder to the same folder read each message once', (t) => {
  const base = tmp('owner-msg-linked-profiles-');
  const realProjects = join(base, 'real-projects');
  const dir = join(realProjects, 'p');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 's.jsonl'), JSON.stringify({
    type: 'user', uuid: 'u1', sessionId: 'ses-linked', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo, message: { content: 'owner linked words' },
  }) + '\n');
  const data = join(base, 'orca-data');
  for (const name of ['work1', 'work2']) {
    const home = join(data, 'claude-profiles', name, 'home');
    mkdirSync(home, { recursive: true });
    try { symlinkSync(realProjects, join(home, 'projects'), 'dir'); }
    catch (e) { t.skip(`cannot create a symlink: ${(e as Error).message}`); return; }
  }
  const saved = process.env.ORCA_USER_DATA_PATH;
  try {
    process.env.ORCA_USER_DATA_PATH = data;
    const msgs = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
      home: join(base, 'unused-home'),
    });
    assert.deepEqual(msgs.map(m => m.msg), ['owner linked words']);
    assert.equal(msgs[0].sid, join(realpathSync(realProjects), 'p', 's.jsonl'));
    assert.ok(msgs[0].legacySids?.includes(join(data, 'claude-profiles', 'work1', 'home', 'projects', 'p', 's.jsonl')));
    assert.ok(msgs[0].legacySids?.includes(join(data, 'claude-profiles', 'work2', 'home', 'projects', 'p', 's.jsonl')));
  } finally {
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('retry recorded under a symlinked Claude profile path applies even when the canonical root is visited first', (t) => {
  const base = tmp('owner-msg-symlink-retry-');
  const realProjects = join(base, 'real-projects');
  const dir = join(realProjects, 'p');
  mkdirSync(dir, { recursive: true });
  const tooOldMs = T0 - 60_000;
  const retryableMs = T0 - 20_000;
  const floorMs = T0 - 30_000;
  writeFileSync(join(dir, 's.jsonl'), [
    JSON.stringify({ type: 'user', uuid: 'u-old', sessionId: 'ses-sr', timestamp: new Date(tooOldMs).toISOString(), cwd: repo, message: { content: 'before retry floor' } }),
    JSON.stringify({ type: 'user', uuid: 'u-mid', sessionId: 'ses-sr', timestamp: new Date(retryableMs).toISOString(), cwd: repo, message: { content: 'recovered symlink retry words' } }),
  ].join('\n') + '\n');
  const symlinkProjects = join(base, 'symlink-projects');
  try { symlinkSync(realProjects, symlinkProjects, 'dir'); }
  catch (e) { t.skip(`cannot create a symlink: ${(e as Error).message}`); return; }
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [realProjects, symlinkProjects],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
    retry: [{ cli: 'claude', sid: symlinkProjects, cwd: '', since: new Date(floorMs).toISOString() }],
  });
  assert.deepEqual(msgs.map(m => m.msg), ['recovered symlink retry words']);
  assert.equal(msgs[0].sid, join(realpathSync(realProjects), 'p', 's.jsonl'));
  assert.ok(msgs[0].legacySids?.includes(join(symlinkProjects, 'p', 's.jsonl')));
});

test('a long owner message copied by forked sessions counts once while machine templates stay out by rule, not frequency', () => {
  const base = tmp('owner-msg-forks-');
  const root = join(base, 'projects');
  const longOwner = 'owner long message copied by several forked sessions and still counted once even though it is long enough to repeat';
  const longOwnerMs = T0 - 100_000;
  const dirs: Record<string, unknown[]> = {};
  for (let i = 1; i <= 4; i++) {
    dirs[`p${i}`] = [
      { type: 'user', uuid: `fork-${i}`, sessionId: `ses-fork-${i}`, timestamp: new Date(longOwnerMs).toISOString(), cwd: repo, message: { content: longOwner } },
      { type: 'user', uuid: `coord-${i}`, sessionId: `ses-fork-${i}`, timestamp: new Date(T0 - 10_000 - i * 1000).toISOString(), cwd: repo, message: { content: `Please carry out this task from my Orca coordinator: synthetic worker task number ${i}` } },
      { type: 'user', uuid: `json-${i}`, sessionId: `ses-fork-${i}`, timestamp: new Date(T0 - 20_000 - i * 1000).toISOString(), cwd: repo, message: { content: `Chỉ dựa vào những gì bạn biết từ cuộc chat, trả về đúng một object JSON: synthetic item ${i}` } },
    ];
  }
  dirs.p1.push({ type: 'user', uuid: 'bank-1', sessionId: 'ses-fork-1', timestamp: new Date(T0 - 3000).toISOString(), cwd: repo, message: { content: 'bank=/synthetic/bank repo=/synthetic/repo dispatch task one' } });
  dirs.p2.push({ type: 'user', uuid: 'bank-2', sessionId: 'ses-fork-2', timestamp: new Date(T0 - 2000).toISOString(), cwd: repo, message: { content: 'bank=/synthetic/bank repo=/synthetic/repo dispatch task two' } });
  for (const [name, records] of Object.entries(dirs)) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [root],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
  });
  assert.deepEqual(msgs.map(m => m.msg), [longOwner]);
});

test('copied messages count once by source, exact time and text while the same words at another time count twice', () => {
  const base = tmp('owner-msg-copies-');
  const root = join(base, 'projects');
  const text = 'keep the change small and focused';
  const write = (name: string, records: unknown[]) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  write('p1', [{ type: 'user', uuid: 'orig', sessionId: 'ses-orig', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, message: { content: text } }]);
  write('p2', [{ type: 'user', uuid: 'copy', sessionId: 'ses-copy', timestamp: new Date(T0 - 5000).toISOString(), cwd: repo, message: { content: text } }]);
  write('p3', [{ type: 'user', uuid: 'again', sessionId: 'ses-orig', timestamp: new Date(T0 + 60_000).toISOString(), cwd: repo, message: { content: text } }]);
  write('p4', [{ type: 'user', uuid: 'untimed-a', sessionId: 'ses-a', cwd: repo, message: { content: 'untimed same words' } }]);
  write('p5', [{ type: 'user', uuid: 'untimed-b', sessionId: 'ses-b', cwd: repo, message: { content: 'untimed same words' } }]);
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [root],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: join(base, 'none-agy'),
  });
  const untimed = msgs.filter(m => m.at === null);
  assert.deepEqual(untimed.map(m => m.msg), ['untimed same words', 'untimed same words']);
  assert.deepEqual(untimed.map(m => m.sourceEventId).sort(), ['untimed-a', 'untimed-b']);
  const timed = msgs.filter(m => m.at !== null);
  assert.deepEqual(timed.map(m => m.ms), [T0 - 5000, T0 + 60_000]);
  assert.deepEqual(timed.map(m => m.msg), [text, text]);
});

test('opencode assistant reply text is read from session_part rows and NO_REPLY is ignored', () => {
  const base = tmp('owner-msg-opencode-parts-');
  const dbPath = join(base, 'opencode-parts.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  db.exec('create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, call_id text, time_created integer not null, time_updated integer not null, data text not null, primary key (message_id, ordinal))');
  db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_parts', repo, null, 1000);
  const msgStmt = db.prepare('insert into session_message values (?,?,?,?,?)');
  const partStmt = db.prepare('insert into session_part values (?,?,?,?,?,?,?,?)');
  msgStmt.run('a1', 'ses_parts', 'assistant', T0 - 9000, JSON.stringify({ content: [] }));
  partStmt.run('a1', 'ses_parts', 0, 'text', null, T0 - 9000, T0 - 9000, JSON.stringify({ type: 'text', text: 'assistant part one' }));
  partStmt.run('a1', 'ses_parts', 1, 'text', null, T0 - 9000, T0 - 9000, JSON.stringify({ type: 'text', text: 'assistant part two' }));
  msgStmt.run('a2', 'ses_parts', 'assistant', T0 - 8000, JSON.stringify({ content: [] }));
  partStmt.run('a2', 'ses_parts', 0, 'text', null, T0 - 8000, T0 - 8000, JSON.stringify({ type: 'text', text: 'NO_REPLY' }));
  msgStmt.run('a3', 'ses_parts', 'assistant', T0 - 7500, JSON.stringify({ content: [] }));
  partStmt.run('a3', 'ses_parts', 0, 'tool', null, T0 - 7500, T0 - 7500, JSON.stringify({ type: 'tool', name: 'synthetic' }));
  msgStmt.run('u1', 'ses_parts', 'user', T0 - 7000, JSON.stringify({ text: 'owner opencode parts words' }));
  db.close();
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: dbPath,
    agyDirPath: join(base, 'none-agy'),
  });
  assert.deepEqual(msgs.map(m => m.msg), ['owner opencode parts words']);
  assert.equal(msgs[0].before, 'assistant part one\nassistant part two');
});

test('Orca agy sessions are read from ORCA_USER_DATA_PATH/agy-sessions and the Mac layout fallback with preceding replies', () => {
  const base = tmp('owner-msg-orca-agy-');
  const seedSession = (agySessions: string) => {
    const home = join(agySessions, 'synthetic-session');
    mkdirSync(home, { recursive: true });
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
    db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
    db.prepare('insert into conversation_summaries values (?,?,?)').run('c_orca', JSON.stringify([repo]), '');
    db.close();
    const logs = join(home, 'brain', 'c_orca', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(T0 - 5000).toISOString(), content: 'orca agy reply before' }),
      JSON.stringify({ type: 'USER_INPUT', created_at: new Date(T0 - 1000).toISOString(), content: '<USER_REQUEST>owner orca agy words</USER_REQUEST>' }),
    ].join('\n') + '\n');
  };
  const data = join(base, 'orca-data');
  seedSession(join(data, 'agy-sessions'));
  const macHome = join(base, 'mac-home');
  seedSession(join(macHome, 'Library', 'Application Support', 'orca', 'agy-sessions'));
  const saved = process.env.ORCA_USER_DATA_PATH;
  try {
    process.env.ORCA_USER_DATA_PATH = data;
    const opts = {
      inGroup: (cwd: string) => cwd === repo,
      sinceMs: 0,
      untilMs,
      claudeRoots: [],
      opencodeDb: join(base, 'none.db'),
    };
    const fromData = readOwnerMessages({ ...opts, home: join(base, 'unused-home') });
    assert.deepEqual(fromData.map(m => m.msg), ['owner orca agy words']);
    assert.equal(fromData[0].before, 'orca agy reply before');
    process.env.ORCA_USER_DATA_PATH = join(base, 'no-orca-data');
    const fromMac = readOwnerMessages({ ...opts, home: macHome });
    assert.deepEqual(fromMac.map(m => m.msg), ['owner orca agy words']);
    assert.equal(fromMac[0].before, 'orca agy reply before');
  } finally {
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('Orca rules update and agent mail blocks are stripped and only the owner sentence is kept on every CLI', () => {
  const rules = '[Orca rules update: your name and the Orca instructions below replace all earlier Orca instructions.]\n\nYour name is Synthetic.\n\n- synthetic rule line one';
  assertEveryCli(`${rules}\n\nowner rules words`, ['owner rules words']);
  assertEveryCli(rules, []);
  assertEveryCli('[Orca rules update: synthetic]\nRule text\n\nPlease fix:\n\n- a\n- b', ['Please fix:\n\n- a\n- b']);
  assertEveryCli('[Agent mail. Status never wakes: synthetic text.]\n\nsynthetic agent mail body', []);
  assertEveryCli('[Request interrupted by user]', []);
  assertEveryCli('[Since your last message: 1 synthetic automation result arrived.]', []);
});

test('an unreadable Claude session file is reported, other messages still load, and a retry entry reads it after restore', (t) => {
  const base = tmp('owner-msg-unreadable-');
  const root = join(base, 'projects');
  const goodDir = join(root, 'p_good');
  const badDir = join(root, 'p_bad');
  mkdirSync(goodDir, { recursive: true });
  mkdirSync(badDir, { recursive: true });
  const stamp = new Date(T0 - 1000).toISOString();
  writeFileSync(join(goodDir, 'good.jsonl'), JSON.stringify({
    type: 'user', uuid: 'g1', sessionId: 'ses-good', timestamp: stamp, cwd: repo, message: { content: 'owner readable words' },
  }) + '\n');
  const badFile = join(badDir, 'bad.jsonl');
  writeFileSync(badFile, JSON.stringify({
    type: 'user', uuid: 'b1', sessionId: 'ses-bad', timestamp: stamp, cwd: repo, message: { content: 'owner unreadable words' },
  }) + '\n');
  chmodSync(badFile, 0o000);
  try {
    let readable = true;
    try { readFileSync(badFile); } catch { readable = false; }
    if (readable) { t.skip('file mode does not deny read'); return; }
    const issues: Array<{ cli: string; sid: string; cwd: string; reason: string }> = [];
    const first = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      claudeRoots: [root],
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
      onIssue: i => issues.push(i),
    });
    assert.deepEqual(first.map(m => m.msg), ['owner readable words']);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].cli, 'claude');
    assert.equal(issues[0].sid, join(realpathSync(badDir), 'bad.jsonl'));
    assert.equal(issues[0].cwd, '');
    chmodSync(badFile, 0o644);
    const floorMs = T0 - 10_000;
    const retried = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: T0,
      untilMs,
      claudeRoots: [root],
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
      retry: [{ cli: 'claude', sid: issues[0].sid, cwd: '', since: new Date(floorMs).toISOString() }],
    });
    assert.deepEqual(retried.map(m => m.msg), ['owner unreadable words']);
  } finally {
    chmodSync(badFile, 0o644);
  }
});

test('an unreadable OpenCode store is reported as an issue and a retry entry reads the store from its floor', () => {
  const base = tmp('owner-msg-store-error-');
  const badDb = join(base, 'opencode.db');
  writeFileSync(badDb, 'not a sqlite database');
  const root = claudeRoot(base, [
    { type: 'user', uuid: 'c1', sessionId: 'ses-c', timestamp: new Date(T0 - 1000).toISOString(), cwd: repo, message: { content: 'owner claude words' } },
  ]);
  const issues: Array<{ cli: string; sid: string; cwd: string; reason: string }> = [];
  const first = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [root],
    opencodeDb: badDb,
    agyDirPath: join(base, 'none-agy'),
    onIssue: i => issues.push(i),
  });
  assert.deepEqual(first.map(m => m.msg), ['owner claude words']);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].cli, 'opencode');
  assert.equal(issues[0].sid, realpathSync(badDb));
  assert.equal(typeof issues[0].reason, 'string');
  rmSync(badDb);
  const oldMs = T0 - 50_000;
  const db = new DatabaseSync(badDb);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_old', repo, null, oldMs);
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m_old', 'ses_old', 'user', oldMs, JSON.stringify({ text: 'ancient opencode after fix' }));
  db.close();
  const retried = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [],
    opencodeDb: badDb,
    agyDirPath: join(base, 'none-agy'),
    retry: [{ cli: 'opencode', sid: issues[0].sid, cwd: '', since: new Date(oldMs - 1000).toISOString() }],
  });
  assert.deepEqual(retried.map(m => m.msg), ['ancient opencode after fix']);
});

test('an unreadable agy transcript is reported for its conversation while other conversations still load', (t) => {
  const base = tmp('owner-msg-agy-broken-');
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  const ins = db.prepare('insert into conversation_summaries values (?,?,?)');
  ins.run('c_good', JSON.stringify([repo]), '');
  ins.run('c_bad', JSON.stringify([repo]), '');
  db.close();
  const goodLogs = join(agy, 'brain', 'c_good', '.system_generated', 'logs');
  mkdirSync(goodLogs, { recursive: true });
  writeFileSync(join(goodLogs, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT', created_at: new Date(T0 - 1000).toISOString(), content: '<USER_REQUEST>owner good agy words</USER_REQUEST>',
  }) + '\n');
  const badLogs = join(agy, 'brain', 'c_bad', '.system_generated', 'logs');
  mkdirSync(badLogs, { recursive: true });
  const loop = join(badLogs, 'transcript.jsonl');
  try { symlinkSync(loop, loop); }
  catch (e) { t.skip(`cannot create a symlink loop: ${(e as Error).message}`); return; }
  const issues: Array<{ cli: string; sid: string; cwd: string; reason: string }> = [];
  const msgs = readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: 0,
    untilMs,
    claudeRoots: [],
    opencodeDb: join(base, 'none.db'),
    agyDirPath: agy,
    onIssue: i => issues.push(i),
  });
  assert.deepEqual(msgs.map(m => m.msg), ['owner good agy words']);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].cli, 'agy');
  assert.equal(issues[0].sid, 'c_bad');
  assert.equal(issues[0].cwd, repo);
  assert.equal(typeof issues[0].reason, 'string');
});

test('a failed Orca profiles discovery is reported and a retry entry reads older sessions under the recovered parent', (t) => {
  const base = tmp('owner-msg-orca-discovery-');
  const data = join(base, 'orca-data');
  const profiles = join(data, 'claude-profiles');
  const projects = join(profiles, 'work1', 'home', 'projects', 'p');
  mkdirSync(projects, { recursive: true });
  const oldMs = T0 - 50_000;
  writeFileSync(join(projects, 's.jsonl'), JSON.stringify({
    type: 'user', uuid: 'u_old', sessionId: 'ses-old', timestamp: new Date(oldMs).toISOString(), cwd: repo, message: { content: 'older claude under failed discovery' },
  }) + '\n');
  const saved = process.env.ORCA_USER_DATA_PATH;
  process.env.ORCA_USER_DATA_PATH = data;
  try {
    chmodSync(profiles, 0o000);
    let readable = true;
    try { readdirSync(profiles); } catch { readable = false; }
    if (readable) { chmodSync(profiles, 0o755); t.skip('directory mode does not deny read'); return; }
    const issues: Array<{ cli: string; sid: string; cwd: string; reason: string }> = [];
    const first = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
      home: join(base, 'unused-home'),
      onIssue: i => issues.push(i),
    });
    assert.deepEqual(first, []);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].cli, 'claude');
    assert.equal(issues[0].sid, join(realpathSync(data), 'claude-profiles'));
    chmodSync(profiles, 0o755);
    const retried = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: T0,
      untilMs,
      opencodeDb: join(base, 'none.db'),
      agyDirPath: join(base, 'none-agy'),
      home: join(base, 'unused-home'),
      retry: [{ cli: 'claude', sid: issues[0].sid, cwd: '', since: new Date(oldMs - 1000).toISOString() }],
    });
    assert.deepEqual(retried.map(m => m.msg), ['older claude under failed discovery']);
  } finally {
    chmodSync(profiles, 0o755);
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('a failed Orca agy-sessions discovery is reported and a retry entry reads older conversations under the recovered parent', (t) => {
  const base = tmp('owner-msg-orca-agy-discovery-');
  const data = join(base, 'orca-data');
  const sessionsBase = join(data, 'agy-sessions');
  const home = join(sessionsBase, 'synthetic-session');
  mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  db.prepare('insert into conversation_summaries values (?,?,?)').run('c_old', JSON.stringify([repo]), '');
  db.close();
  const oldMs = T0 - 50_000;
  const logs = join(home, 'brain', 'c_old', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT', created_at: new Date(oldMs).toISOString(), content: '<USER_REQUEST>older agy under failed discovery</USER_REQUEST>',
  }) + '\n');
  const saved = process.env.ORCA_USER_DATA_PATH;
  process.env.ORCA_USER_DATA_PATH = data;
  try {
    chmodSync(sessionsBase, 0o000);
    let readable = true;
    try { readdirSync(sessionsBase); } catch { readable = false; }
    if (readable) { chmodSync(sessionsBase, 0o755); t.skip('directory mode does not deny read'); return; }
    const issues: Array<{ cli: string; sid: string; cwd: string; reason: string }> = [];
    const first = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: 0,
      untilMs,
      claudeRoots: [],
      opencodeDb: join(base, 'none.db'),
      home: join(base, 'unused-home'),
      onIssue: i => issues.push(i),
    });
    assert.deepEqual(first, []);
    const issue = issues.find(i => i.cli === 'agy');
    assert.ok(issue);
    assert.equal(issue.sid, join(realpathSync(data), 'agy-sessions'));
    chmodSync(sessionsBase, 0o755);
    const retried = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: T0,
      untilMs,
      claudeRoots: [],
      opencodeDb: join(base, 'none.db'),
      retry: [{ cli: 'agy', sid: issue.sid, cwd: '', since: new Date(oldMs - 1000).toISOString() }],
    });
    assert.deepEqual(retried.map(m => m.msg), ['older agy under failed discovery']);
  } finally {
    chmodSync(sessionsBase, 0o755);
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('discovery retry works when both the Orca data parent dir and profile or agy-session folder are symlinked', (t) => {
  const base = tmp('owner-msg-symlink-parent-discovery-');
  const realData = join(base, 'real-data');
  const linkData = join(base, 'link-data');
  const realProjects = join(base, 'real-projects');
  const realAgySession = join(base, 'real-agy-session');
  const oldMs = T0 - 50_000;
  const floorIso = new Date(oldMs - 1000).toISOString();

  mkdirSync(join(realProjects, 'p'), { recursive: true });
  writeFileSync(join(realProjects, 'p', 's.jsonl'), JSON.stringify({
    type: 'user', uuid: 'u_sym', sessionId: 'ses-sym', timestamp: new Date(oldMs).toISOString(), cwd: repo, message: { content: 'symlink parent claude' },
  }) + '\n');

  mkdirSync(realAgySession, { recursive: true });
  const agyDb = new DatabaseSync(join(realAgySession, 'conversation_summaries.db'));
  agyDb.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  agyDb.prepare('insert into conversation_summaries values (?,?,?)').run('c_sym', JSON.stringify([repo]), '');
  agyDb.close();
  const agyLogs = join(realAgySession, 'brain', 'c_sym', '.system_generated', 'logs');
  mkdirSync(agyLogs, { recursive: true });
  writeFileSync(join(agyLogs, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT', created_at: new Date(oldMs).toISOString(), content: '<USER_REQUEST>symlink parent agy</USER_REQUEST>',
  }) + '\n');

  const profileHome = join(realData, 'claude-profiles', 'work1', 'home');
  const agySessionsDir = join(realData, 'agy-sessions');
  mkdirSync(profileHome, { recursive: true });
  mkdirSync(agySessionsDir, { recursive: true });
  try {
    symlinkSync(realData, linkData, 'dir');
    symlinkSync(realProjects, join(profileHome, 'projects'), 'dir');
    symlinkSync(realAgySession, join(agySessionsDir, 's1'), 'dir');
  } catch (e) {
    t.skip(`cannot create a symlink: ${(e as Error).message}`);
    return;
  }

  const saved = process.env.ORCA_USER_DATA_PATH;
  process.env.ORCA_USER_DATA_PATH = linkData;
  try {
    const msgs = readOwnerMessages({
      inGroup: cwd => cwd === repo,
      sinceMs: T0,
      untilMs,
      opencodeDb: join(base, 'none.db'),
      home: join(base, 'unused-home'),
      retry: [
        { cli: 'claude', sid: join(realpathSync(realData), 'claude-profiles'), cwd: '', since: floorIso },
        { cli: 'agy', sid: join(realpathSync(realData), 'agy-sessions'), cwd: '', since: floorIso },
      ],
    });
    assert.deepEqual(msgs.map(m => m.msg).sort(), ['symlink parent agy', 'symlink parent claude']);
  } finally {
    if (saved === undefined) delete process.env.ORCA_USER_DATA_PATH;
    else process.env.ORCA_USER_DATA_PATH = saved;
  }
});

test('failing OpenCode and agy children inherit the recovered parent retry floor as issue.since', () => {
  const base = tmp('owner-msg-child-since-');
  const floorMs = T0 - 50_000;
  const floorIso = new Date(floorMs).toISOString();

  const dbPath = join(base, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('create table session_v2 (id text primary key, directory text, parent_id text, time_updated integer)');
  db.exec('create table session_message (id text primary key, session_id text, type text, time_created integer, data text)');
  db.prepare('insert into session_v2 values (?,?,?,?)').run('ses_child', repo, null, floorMs + 1000);
  db.prepare('insert into session_message values (?,?,?,?,?)').run('m_bad', 'ses_child', 'user', floorMs + 1000, '{bad');
  db.close();

  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const agyDb = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  agyDb.exec('create table conversation_summaries (conversation_id text primary key, workspace_uris text, parent_conversation_id text)');
  agyDb.prepare('insert into conversation_summaries values (?,?,?)').run('c_child', JSON.stringify([repo]), '');
  agyDb.close();

  const issues: Array<{ cli: string; sid: string; cwd: string; reason: string; since?: string }> = [];
  readOwnerMessages({
    inGroup: cwd => cwd === repo,
    sinceMs: T0,
    untilMs,
    claudeRoots: [],
    opencodeDb: dbPath,
    agyDirPath: agy,
    retry: [
      { cli: 'opencode', sid: realpathSync(dbPath), cwd: '', since: floorIso },
      { cli: 'agy', sid: realpathSync(agy), cwd: '', since: floorIso },
    ],
    onIssue: i => issues.push(i),
  });
  const opencodeIssue = issues.find(i => i.cli === 'opencode' && i.sid === 'ses_child');
  const agyIssue = issues.find(i => i.cli === 'agy' && i.sid === 'c_child');
  assert.ok(opencodeIssue);
  assert.equal(opencodeIssue.since, floorIso);
  assert.ok(agyIssue);
  assert.equal(agyIssue.since, floorIso);
});
