import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeRoleEntry } from './role-map.mjs';
import { linkText } from './backlog.mjs';
import { today } from '../infra/time.mjs';
import {
  actionLedgerDir,
  actionLedgerFile,
  appendAction,
  detectCli,
  parseSinceMs,
  readActions,
  withLedgerLock,
} from './action-ledger.mjs';

const DETAIL_MAX_BYTES = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8')).ledger.detail_max_bytes.default;
const asDate = (/** @type {number} */ ms) => /** @type {Date} */ (/** @type {unknown} */ (ms));

/** @param {import('node:test').TestContext} t @param {string} [proj] */
function makeSandbox(t, proj = 'proj-a') {
  const root = mkdtempSync(join(tmpdir(), 'action-ledger-ent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bank = join(root, 'bank');
  const repo = join(root, proj);
  mkdirSync(bank, { recursive: true });
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return { root, bank, repo, proj };
}

const cleanEnv = (extra = {}) => ({
  PATH: process.env.PATH || '',
  HOME: process.env.HOME || '',
  ...extra,
});

/** @param {Record<string, string | undefined>} vars @param {() => void} fn */
function withEnv(vars, fn) {
  /** @type {Record<string, string | undefined>} */
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fn(); } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('detectCli derives agy, opencode, claude, or ? (agy wins over inherited CLAUDECODE)', () => {
  assert.equal(detectCli(cleanEnv({ CLAUDECODE: '1' })), 'claude');
  assert.equal(detectCli(cleanEnv({ OPENCODE: '1' })), 'opencode');
  assert.equal(detectCli(cleanEnv({ ANTIGRAVITY_AGENT: '1' })), 'agy');
  assert.equal(detectCli(cleanEnv({ ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'conv-1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cl-1' })), 'agy');
  assert.equal(detectCli(cleanEnv()), '?');
});

test('appendAction resolves role from role-map, falls back to ? when handle unset, and resolves claimed item and session', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  execFileSync('git', ['checkout', '-q', '-b', 'feat-one'], { cwd: repo });
  mkdirSync(join(bank, 'work', proj, 'backlog'), { recursive: true });
  writeFileSync(join(bank, 'work', proj, 'backlog', 'item-one.md'), '# Item One\n');
  writeFileSync(join(bank, 'work', proj, 'backlog', 'item-one.claim'), linkText('feat-one', repo));

  writeRoleEntry('term_impl1', 'implementer', { bank });
  const now1 = new Date(2026, 10, 26, 9, 15, 0);
  const r1 = appendAction(
    { action: 'commit', detail: 'abc1234 add ledger' },
    { bank, cwd: repo, env: cleanEnv({ ORCA_TERMINAL_HANDLE: 'term_impl1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-claude-1234' }), now: now1 },
  );
  assert.deepEqual(r1, {
    t: now1.toISOString(),
    cli: 'claude',
    session: 'sess-claude-1234',
    actor: 'term_impl1',
    role: 'implementer',
    branch: 'feat-one',
    item: 'item-one',
    action: 'commit',
    detail: 'abc1234 add ledger',
  });

  const now2 = new Date(2026, 10, 26, 9, 20, 0);
  const r2 = appendAction(
    { action: 'commit', detail: 'def5678 manual commit' },
    { bank, cwd: repo, env: cleanEnv(), now: now2 },
  );
  assert.ok(r2);
  assert.equal(r2.cli, '?');
  assert.equal(r2.session, '');
  assert.equal(r2.actor, '?');
  assert.equal(r2.role, '?');
  assert.equal(r2.item, 'item-one');

  const rAgy = appendAction(
    { action: 'commit', detail: 'agy commit' },
    { bank, cwd: repo, env: cleanEnv({ ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-9999', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-claude-1234' }), now: new Date(2026, 10, 26, 9, 21, 0) },
  );
  assert.ok(rAgy);
  assert.equal(rAgy.cli, 'agy');
  assert.equal(rAgy.session, 'agy-conv-9999');

  const rOc = appendAction(
    { action: 'commit', detail: 'oc commit' },
    { bank, cwd: repo, env: cleanEnv({ OPENCODE: '1', OPENCODE_SESSION_ID: 'oc-sess-5678' }), now: new Date(2026, 10, 26, 9, 22, 0) },
  );
  assert.ok(rOc);
  assert.equal(rOc.cli, 'opencode');
  assert.equal(rOc.session, 'oc-sess-5678');

  const rOverride = appendAction(
    { action: 'commit', detail: 'override', cli: 'claude', session: 'custom-sess' },
    { bank, cwd: repo, env: cleanEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'ignored' }), now: new Date(2026, 10, 26, 9, 23, 0) },
  );
  assert.ok(rOverride);
  assert.equal(rOverride.session, 'custom-sess');

  const expectedFile = actionLedgerFile(proj, now1, bank);
  assert.equal(expectedFile, join(bank, 'work', proj, 'ledger', `${today(now1).slice(0, 7)}.jsonl`));
  const lines = readFileSync(expectedFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 5);
  assert.equal(lines[0].actor, 'term_impl1');
  assert.equal(lines[1].actor, '?');
});

test('actionLedgerFile uses local month and readActions rolls across month files with filters', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  const localFeb = new Date(2026, 1, 1, 0, 5, 0);
  assert.equal(actionLedgerFile(proj, localFeb, bank), join(actionLedgerDir(proj, bank), `${today(localFeb).slice(0, 7)}.jsonl`));

  const jan = new Date(2026, 0, 15, 12, 0, 0);
  const feb = new Date(2026, 1, 10, 12, 0, 0);
  appendAction({ action: 'backlog:add', item: 'a-1', detail: 'first' }, { bank, cwd: repo, env: cleanEnv({ ORCA_TERMINAL_HANDLE: 'term_a', OPENCODE: '1', OPENCODE_SESSION_ID: 'oc-11112222' }), now: jan });
  appendAction({ action: 'commit', item: 'b-2', detail: 'second' }, { bank, cwd: repo, env: cleanEnv({ ORCA_TERMINAL_HANDLE: 'term_b', ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'agy-33334444' }), now: feb });
  appendAction({ action: 'backlog:done', item: 'a-1', detail: 'third' }, { bank, cwd: repo, env: cleanEnv({ ORCA_TERMINAL_HANDLE: 'term_a', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cl-55556666' }), now: new Date(2026, 1, 12, 8, 0, 0) });

  assert.equal(readActions({ project: proj, bank }).length, 3);
  assert.deepEqual(readActions({ project: proj, item: 'a-1', bank }).map(r => r.detail), ['first', 'third']);
  assert.deepEqual(readActions({ project: proj, actor: 'term_b', bank }).map(r => r.detail), ['second']);
  assert.deepEqual(readActions({ project: proj, session: 'agy-3333', bank }).map(r => r.detail), ['second']);
  assert.deepEqual(readActions({ project: proj, since: '2026-02-01', bank }).map(r => r.detail), ['second', 'third']);
  const febEvents = readActions({ project: proj, since: '20d', bank, now: new Date(2026, 1, 15, 12, 0, 0) });
  assert.deepEqual(febEvents.map(r => r.detail), ['second', 'third']);
});

test('detail collapses whitespace and truncates cleanly within ledger.detail_max_bytes and env override', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  const longDetail = 'line1\nline2\t' + '😀'.repeat(80);
  const maxBytes = DETAIL_MAX_BYTES;
  const row = appendAction(
    { action: 'commit', detail: longDetail },
    { bank, cwd: repo, env: cleanEnv(), now: new Date(2026, 10, 26, 10, 0, 0) },
  );
  assert.ok(row);
  assert.ok(!/[\r\n]/.test(row.detail));
  assert.ok(Buffer.byteLength(row.detail, 'utf8') <= maxBytes);
  assert.ok(!row.detail.includes('\uFFFD'));

  const shortRow = appendAction(
    { action: 'commit', detail: 'abcdefghijklmnopqrstuvwxyz' },
    { bank, cwd: repo, env: cleanEnv({ BANK_LEDGER_DETAIL_MAX_BYTES: '16' }), now: new Date(2026, 10, 26, 10, 1, 0) },
  );
  assert.ok(shortRow);
  assert.ok(Buffer.byteLength(shortRow.detail, 'utf8') <= 16);
  assert.equal(readActions({ project: proj, bank }).length, 2);
});

test('appendAction fails open when bank is missing or ledger dir is unwritable', (t) => {
  const { root, bank, repo, proj } = makeSandbox(t);
  assert.equal(appendAction({ action: 'commit', detail: 'x' }, { bank: join(root, 'missing-bank'), cwd: repo, env: cleanEnv() }), null);

  if (process.getuid?.() !== 0) {
    const workProj = join(bank, 'work', proj);
    mkdirSync(workProj, { recursive: true });
    chmodSync(workProj, 0o555);
    t.after(() => { try { chmodSync(workProj, 0o755); } catch {} });
    assert.equal(appendAction({ action: 'commit', detail: 'x' }, { bank, cwd: repo, env: cleanEnv() }), null);
  }
});

test('withLedgerLock runs a failing callback once and reports it, with the lock free or held', (t) => {
  const { bank, proj } = makeSandbox(t);
  process.env.BANK_LEDGER_LOCK_WAIT_MS = '1';
  t.after(() => { delete process.env.BANK_LEDGER_LOCK_WAIT_MS; });
  /** @type {string[]} */
  const errors = [];
  t.mock.method(console, 'error', (/** @type {string} */ m) => { errors.push(m); });
  let calls = 0;
  const failing = () => { calls++; throw new Error('append broke'); };

  withLedgerLock(proj, failing, { bank });
  assert.equal(calls, 1);
  assert.deepEqual(errors, ['bank: action-ledger: append broke']);

  errors.length = 0;
  withLedgerLock(proj, () => withLedgerLock(proj, failing, { bank }), { bank });
  assert.equal(calls, 2);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /lock held by another writer/);
  assert.equal(errors[1], 'bank: action-ledger: append broke');
});

test('clipUtf8, detectCli, appendAction, parseSinceMs, readActions edge cases', () => {
  const maxBytes = DETAIL_MAX_BYTES;
  const bank = mkdtempSync(join(tmpdir(), 'al-edge-'));
  try {
    assert.equal(detectCli({ ANTIGRAVITY_CONVERSATION_ID: 'c1' }), 'agy');
    assert.equal(detectCli({ AGY: '1' }), 'agy');
    assert.equal(detectCli({ OPENCODE_CLIENT: '1' }), 'opencode');
    assert.equal(detectCli({ OPENCODE_PID: '1' }), 'opencode');

    const ts = Date.parse('2026-11-02T12:00:00.000Z');
    const exact = 'a'.repeat(maxBytes);
    const r1 = /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction(
      { project: 'p', action: 'act', branch: 'HEAD', detail: exact, meta: {} },
      { bank, cwd: bank, env: {}, now: asDate(ts) }
    ));
    assert.equal(r1.detail, exact);
    assert.equal(r1.item, '');
    assert.equal('meta' in r1, false);

    const overAscii = 'a'.repeat(maxBytes + 1);
    const r2 = /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction(
      { project: 'p', action: 'act', detail: overAscii, meta: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (['x'])) },
      { bank, cwd: bank, env: {}, now: asDate(ts + 1000) }
    ));
    assert.ok(Buffer.byteLength(r2.detail, 'utf8') <= maxBytes);
    assert.ok(r2.detail.endsWith('…'));
    assert.equal('meta' in r2, false);

    const utf8Straddle = 'a'.repeat(maxBytes - 4) + 'ééé';
    const r3 = /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction(
      { project: 'p', action: 'act', detail: utf8Straddle, meta: { ok: 1 } },
      { bank, cwd: bank, env: {}, now: asDate(ts + 2000) }
    ));
    assert.ok(Buffer.byteLength(r3.detail, 'utf8') <= maxBytes);
    assert.equal(r3.detail.includes('\uFFFD'), false);
    assert.deepEqual(r3.meta, { ok: 1 });

    const r4 = /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction({ project: 'p', action: 'act' }, { bank, cwd: bank, env: {}, now: asDate(ts + 3000) }));
    assert.equal(r4.branch, '?');

    assert.equal(actionLedgerFile('p', asDate(ts), bank).endsWith('2026-11.jsonl'), true);
    assert.equal(parseSinceMs(null), null);
    assert.equal(parseSinceMs('1d', asDate(ts)), ts - 86400_000);
    assert.equal(parseSinceMs('2026-11-02T12:00:00.000Z', asDate(ts)), ts);

    writeFileSync(actionLedgerFile('p', asDate(ts), bank), 'null\n[1]\n', { flag: 'a' });
    assert.deepEqual(readActions({ project: '.bad', bank }), []);
    assert.deepEqual(readActions({ project: 'p', bank: '' }), []);
    const atTs = readActions({ project: 'p', bank, since: '2026-11-02T12:00:00.000Z' });
    assert.equal(atTs.length, 4);
  } finally {
    rmSync(bank, { recursive: true, force: true });
  }
});

test('clipUtf8: exact clipped output at byte boundaries (ascii and split multibyte)', () => {
  const bank = mkdtempSync(join(tmpdir(), 'al-clip-'));
  try {
    const append = (/** @type {string} */ detail, /** @type {number} */ max) => /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction(
      { project: 'p', action: 'act', detail },
      { bank, cwd: bank, env: { BANK_LEDGER_DETAIL_MAX_BYTES: String(max) }, now: asDate(Date.parse('2026-11-02T12:00:00.000Z')) },
    ));

    const tiny = append('abcdef', 2);
    assert.equal(tiny.detail, '…');

    const ascii = append('abcdefghijklmnopqrstuvwxyz', 16);
    assert.equal(ascii.detail, 'abcdefghijklm…');

    const split = append('a'.repeat(12) + 'é'.repeat(5), 16);
    assert.equal(split.detail, 'a'.repeat(12) + '…');
  } finally {
    rmSync(bank, { recursive: true, force: true });
  }
});

test('appendAction rejects a project name that is not a project name', () => {
  const bank = mkdtempSync(join(tmpdir(), 'al-badproj-'));
  try {
    assert.equal(appendAction({ project: '../bad', action: 'act' }, { bank, cwd: bank, env: {}, now: asDate(0) }), null);
    assert.deepEqual(readActions({ project: '../bad', bank }), []);
  } finally {
    rmSync(bank, { recursive: true, force: true });
  }
});

test('appendAction: role falls back to ?, branch HEAD/? never claims, bad JSONL rows skipped', () => {
  const bank = mkdtempSync(join(tmpdir(), 'al-claim-'));
  try {
    const back = join(bank, 'work', 'p', 'backlog');
    mkdirSync(back, { recursive: true });
    writeFileSync(join(back, 'a.md'), 'x\n');
    writeFileSync(join(back, 'a.claim'), 'HEAD\n');
    writeFileSync(join(back, 'b.md'), 'x\n');
    writeFileSync(join(back, 'b.claim'), '?\n');
    const ts = Date.parse('2026-11-02T12:00:00.000Z');
    const append = (/** @type {string} */ branch) => /** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction(
      { project: 'p', action: 'act', branch },
      { bank, cwd: bank, env: {}, now: asDate(ts) },
    ));
    const r = append('main');
    assert.equal(r.role, '?');
    assert.equal(r.item, '');
    assert.equal(append('HEAD').item, '');
    assert.equal(append('?').item, '');
    assert.equal(/** @type {NonNullable<ReturnType<typeof appendAction>>} */ (appendAction({ project: 'p', action: 'act', branch: 'main', actor: 'solo' }, { bank, cwd: bank, env: {}, now: asDate(ts) })).role, '?');

    writeFileSync(actionLedgerFile('p', asDate(ts), bank), '"str"\n5\nnull\n', { flag: 'a' });
    const rows = readActions({ project: 'p', bank });
    assert.equal(rows.length, 4);
    assert.ok(rows.every(x => x && typeof x === 'object' && !Array.isArray(x)));

    mkdirSync(join(bank, 'bad', 'ledger'), { recursive: true });
    writeFileSync(join(bank, 'bad', 'ledger', '2026-11.jsonl'), JSON.stringify({ t: new Date(ts).toISOString(), action: 'act' }) + '\n');
    assert.deepEqual(readActions({ project: '../bad', bank }), []);
  } finally {
    rmSync(bank, { recursive: true, force: true });
  }
});

test('appendAction resolves role from session-handle, worker-sessions, and item from role-map on unclaimed branch', (t) => {
  const { bank, repo } = makeSandbox(t);
  writeRoleEntry('term_oc_1', 'implementer', { bank, item: 'feat-one' });
  mkdirSync(join(bank, '.cache', 'opencode-session-handles'), { recursive: true });
  writeFileSync(join(bank, '.cache', 'opencode-session-handles', 'ses_oc_1.json'), JSON.stringify({ sessionId: 'ses_oc_1', handle: 'term_oc_1', writtenAt: new Date().toISOString() }));
  writeFileSync(join(bank, '.cache', 'role-map-worker-sessions'), 'ses_ws_1\treviewer\nses_ws_generic\tworker\n');

  const ocRow = appendAction(
    { action: 'commit', branch: 'main', detail: 'oc commit' },
    { bank, cwd: repo, env: cleanEnv({ OPENCODE: '1', OPENCODE_SESSION_ID: 'ses_oc_1' }) },
  );
  assert.equal(ocRow?.actor, 'term_oc_1');
  assert.equal(ocRow?.role, 'implementer');
  assert.equal(ocRow?.item, 'feat-one');

  const wsRow = appendAction(
    { action: 'commit', branch: 'main', detail: 'ws commit' },
    { bank, cwd: repo, env: cleanEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'ses_ws_1' }) },
  );
  assert.equal(wsRow?.role, 'reviewer');

  const genericRow = appendAction(
    { action: 'commit', branch: 'main', detail: 'generic' },
    { bank, cwd: repo, env: cleanEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'ses_ws_generic' }) },
  );
  assert.equal(genericRow?.role, '?');
});

test('appendAction resolves role bot for a bot.json-only Orca bot folder with no handle or role entry', (t) => {
  const { root, bank, proj } = makeSandbox(t);
  const data = join(root, 'orca-data');
  const bot = join(data, 'bots', 'demo');
  mkdirSync(bot, { recursive: true });
  writeFileSync(join(bot, 'bot.json'), '{}');
  withEnv({ ORCA_USER_DATA_PATH: data, BANK_ORCA_BOTS_DIR: undefined }, () => {
    const row = appendAction(
      { project: proj, action: 'commit', branch: 'main', detail: 'bot json commit' },
      { bank, cwd: bot, env: cleanEnv(), now: new Date(2026, 10, 26, 9, 30, 0) },
    );
    assert.ok(row);
    assert.equal(row.role, 'bot');
    assert.equal(row.actor, '?');
  });
});

test('appendAction stores a bank role or the generic subagent role, and ? for any other role string', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  const now = new Date(2026, 10, 26, 9, 0, 0);
  const write = (/** @type {string} */ role) => appendAction({ project: proj, action: 'unit:done', actor: 'solo', session: 'sess-x', role }, { bank, cwd: repo, env: cleanEnv(), now })?.role;
  assert.equal(write('implementer'), 'implementer');
  assert.equal(write('subagent'), 'subagent');
  assert.equal(write('statusline-setup'), '?');
  assert.equal(write('Explore'), '?');
  assert.equal(write('?'), '?');
  assert.deepEqual(readActions({ project: proj, bank }).map(r => r.role), ['implementer', 'subagent', '?', '?', '?']);
});

test('appendAction stores a bank role given in upper or mixed case lower-cased, and ? for an unknown one', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  const now = new Date(2026, 10, 26, 9, 0, 0);
  const write = (/** @type {string} */ role) => appendAction({ project: proj, action: 'unit:done', actor: 'solo', session: 'sess-x', role }, { bank, cwd: repo, env: cleanEnv(), now })?.role;
  assert.equal(write('Reviewer'), 'reviewer');
  assert.equal(write('IMPLEMENTER'), 'implementer');
  assert.equal(write('Subagent'), 'subagent');
  assert.equal(write('Statusline-Setup'), '?');
});

test('readActions filters by action, role, and item key (open, done, and dropped fallback)', (t) => {
  const { bank, repo, proj } = makeSandbox(t);
  const bd = join(bank, 'work', proj, 'backlog');
  const dd = join(bd, 'done');
  mkdirSync(dd, { recursive: true });
  writeFileSync(join(bd, 'sm-10-open.md'), '---\nkey: SM-10\nkind: feat\nstatus: ready\n---\n# Open\n');
  writeFileSync(join(dd, '2026-12-01-sm-11-done.md'), '---\nkey: SM-11\nkind: feat\nstatus: done\n---\n# Done\n');

  const now = new Date(2026, 11, 20, 12, 0, 0);
  appendAction({ project: proj, action: 'backlog:add', item: 'sm-10-open', role: 'lead', detail: 'open add', meta: { key: 'SM-10' } }, { bank, cwd: repo, env: cleanEnv(), now });
  appendAction({ project: proj, action: 'commit', item: 'sm-10-open', role: 'implementer', detail: 'open commit' }, { bank, cwd: repo, env: cleanEnv(), now });
  appendAction({ project: proj, action: 'backlog:done', item: 'sm-11-done', role: 'lead', detail: 'done close' }, { bank, cwd: repo, env: cleanEnv(), now });
  appendAction({ project: proj, action: 'backlog:add', item: 'dropped-slug', role: 'lead', detail: 'drop by meta', meta: { key: 'SM-12' } }, { bank, cwd: repo, env: cleanEnv(), now });
  appendAction({ project: proj, action: 'backlog:drop', item: 'sm-13-dropped', role: 'reviewer', detail: 'drop by prefix' }, { bank, cwd: repo, env: cleanEnv(), now });
  appendAction({ project: proj, action: 'backlog:add', item: 'SM-14', role: 'lead', detail: 'exact key' }, { bank, cwd: repo, env: cleanEnv(), now });

  assert.deepEqual(readActions({ project: proj, action: 'commit', bank }).map(r => r.detail), ['open commit']);
  assert.deepEqual(readActions({ project: proj, role: 'reviewer', bank }).map(r => r.detail), ['drop by prefix']);
  assert.deepEqual(readActions({ project: proj, role: 'Lead', action: 'backlog:done', bank }).map(r => r.detail), ['done close']);

  assert.deepEqual(readActions({ project: proj, item: 'SM-10', bank }).map(r => r.detail), ['open add', 'open commit']);
  assert.deepEqual(readActions({ project: proj, item: 'sm-10', bank }).map(r => r.detail), ['open add', 'open commit']);
  assert.deepEqual(readActions({ project: proj, item: 'SM-11', bank }).map(r => r.detail), ['done close']);
  assert.deepEqual(readActions({ project: proj, item: 'SM-12', bank }).map(r => r.detail), ['drop by meta']);
  assert.deepEqual(readActions({ project: proj, item: 'sm-13', bank }).map(r => r.detail), ['drop by prefix']);
  assert.deepEqual(readActions({ project: proj, item: 'SM-14', bank }).map(r => r.detail), ['exact key']);
});
