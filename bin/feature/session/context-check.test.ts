import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, existsSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { g, tmp, mkrepo, spawnBank } from '../../testkit.ts';
import { runBank, type RunBankResult } from '../../testkit/cli.ts';
import { today } from '../../infra/time.ts';
import { writeRoleEntry } from '../../entity/role-map.ts';
const CC_BANK = tmp('cc-bank-');
const ccEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, MEMORY_BANK: CC_BANK, ...extra });
const ccBank = (input: string | Record<string, unknown>, env?: NodeJS.ProcessEnv) =>
  runBank(['context-check'], { input: typeof input === 'string' ? input : JSON.stringify(input), env: env ?? ccEnv(), stdinIsTerminal: false });
const markerOf = (sid: string) => join(tmpdir(), `bank-ctx-guard-${sid.replace(/\W/g, '')}`);
const dispatchMarkerOf = (sid: string) => join(tmpdir(), `bank-ctx-dispatch-${sid.replace(/\W/g, '')}`);
const ORCA_STUB = tmp('cc-orca-');
writeFileSync(join(ORCA_STUB, 'orca'), `#!/bin/sh
[ -n "$FAKE_ORCA_LOG" ] && printf '%s\\n' "$*" >> "$FAKE_ORCA_LOG"
[ -n "$FAKE_ORCA_SLEEP" ] && sleep "$FAKE_ORCA_SLEEP"
[ -n "$FAKE_ORCA_FAIL" ] && exit 1
printf '%s\\n' "$FAKE_ORCA_WORKERS"
`, { mode: 0o755 });
const ORIGINAL_PATH = process.env.PATH;
process.env.PATH = `${ORCA_STUB}:${process.env.PATH}`;
after(() => { process.env.PATH = ORIGINAL_PATH; });
const orcaWorkers = (workers: unknown[]) => JSON.stringify({ ok: true, result: { workers } });
const activeWorker = (handle: string) => ({ dispatchStatus: 'dispatched', agentTerminalHandle: handle });
const ccRun = (bank: string, h: Record<string, unknown>, env: Record<string, string> = {}) =>
  runBank(['context-check'], { input: JSON.stringify(h), env: { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_SESSION_ID: '', ...env }, stdinIsTerminal: false });
const orcaCallCount = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0);

test('context-check: warns at 187k on main thread only, Stop only in a hook loop once, never fails', async () => {
  const d = tmp(), f = join(d, 't.jsonl');
  const a = (tok: number, side: boolean = false) => JSON.stringify({ type: 'assistant', isSidechain: side, message: { usage: { input_tokens: 10, cache_read_input_tokens: tok - 10, cache_creation_input_tokens: 0 } } });
  const cg = (input: string) => ccBank(input);
  const guard = async (lines: string[], h: Record<string, unknown> = {}) => { writeFileSync(f, lines.join('\n') + '\n'); const r = await cg(JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: f, session_id: `s${Math.random()}`.replace('.', ''), ...h })); assert.equal(r.status, 0); return r.stdout; };
  assert.equal(await guard([a(186999)]), '', 'silent below 187k');
  assert.match(JSON.parse(await guard([a(40000), a(187000)])).hookSpecificOutput.additionalContext, /Context 187k tokens/);
  assert.equal(await guard([a(205000), a(40000)]), '');
  assert.equal(await guard([a(40000), a(205000, true), '{bad']), '', 'sidechain and junk ignored');
  assert.equal(await guard([a(205000)], { hook_event_name: 'Stop' }), '', 'Stop outside a hook loop would force a continue');
  const sid = `loop${process.pid}`;
  assert.equal(JSON.parse(await guard([a(205000)], { hook_event_name: 'Stop', stop_hook_active: true, session_id: sid })).hookSpecificOutput.hookEventName, 'Stop');
  assert.equal(await guard([a(205000)], { hook_event_name: 'Stop', stop_hook_active: true, session_id: sid }), '', 'Stop warns once per session');
  rmSync(markerOf(sid));
  assert.match(await guard([a(205000), a(0)]), /205k/, 'zero-usage synthetic message skipped');
  assert.match(JSON.parse((await cg(JSON.stringify({ tokens: 205000 }))).stdout).hookSpecificOutput.additionalContext, /Context 205k tokens/);
  assert.equal((await cg(JSON.stringify({ tokens: 1000 }))).stdout, '');
  assert.equal((await cg('{"transcript_path":"/nope"}')).status, 0);
});

test('context-check: turn 1 before the transcript file exists prints nothing', () => {
  const r = spawnBank(['context-check'], { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `t1${process.pid}`, transcript_path: join(tmp(), 'absent.jsonl') }) });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '');
});

test('context-check: stops at compact boundary, PreCompact resets Stop-loop marker', async () => {
  const d = tmp(), f = join(d, 't.jsonl');
  const a = (tok: number) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: tok - 10, cache_creation_input_tokens: 0 } } });
  const cb = (postTokens: number) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens } });
  const cg = (input: string | Record<string, unknown>) => ccBank(input);
  const guard = async (lines: string[], h: Record<string, unknown> = {}) => { writeFileSync(f, lines.join('\n') + '\n'); const r = await cg(JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: f, session_id: `s${Math.random()}`.replace('.', ''), ...h })); assert.equal(r.status, 0); return r.stdout; };
  assert.equal(await guard([a(205000), cb(10000)]), '');
  assert.match(JSON.parse(await guard([a(205000), cb(10000), a(201000)])).hookSpecificOutput.additionalContext, /Context 201k tokens/);
  const sid = `loop-compact-${process.pid}`, mark = markerOf(sid);
  rmSync(mark, { force: true });
  const stopH = { hook_event_name: 'Stop', stop_hook_active: true, session_id: sid };
  assert.match(JSON.parse(await guard([a(205000)], stopH)).hookSpecificOutput.additionalContext, /Context 205k tokens/);
  assert.equal(await guard([a(205000)], stopH), '', 'second Stop is silent');
  const pc = await cg({ hook_event_name: 'PreCompact', session_id: sid });
  assert.equal(pc.status, 0);
  assert.match(pc.stdout, /^Leave out of the summary any context size or token count .*\/handoff or \/compact/, 'PreCompact stdout tells the summary to drop the stale warning');
  assert.ok(!pc.stdout.startsWith('{'), 'plain text, not a hook JSON envelope');
  assert.match(JSON.parse(await guard([a(205000), cb(10000), a(201000)], stopH)).hookSpecificOutput.additionalContext, /Context 201k tokens/);
  rmSync(mark, { force: true });
  assert.equal(existsSync(mark), false, 'cleanup hits the sanitized marker path');
});

test('context-check: assistant usage older than the last PreCompact is stale, a newer one warns', async () => {
  const f = join(tmp(), 't.jsonl'), sid = `stale${process.pid}`;
  const at = (tok: number, ms: number) => JSON.stringify({ type: 'assistant', timestamp: new Date(ms).toISOString(), message: { usage: { input_tokens: 10, cache_read_input_tokens: tok - 10, cache_creation_input_tokens: 0 } } });
  const cg = (input: Record<string, unknown>) => ccBank(input);
  const guard = async (lines: string[]) => { writeFileSync(f, lines.join('\n') + '\n'); return (await cg({ hook_event_name: 'UserPromptSubmit', transcript_path: f, session_id: sid })).stdout; };
  const stamp = join(tmpdir(), `bank-ctx-compact-${sid}`);
  rmSync(stamp, { force: true });
  try {
    const old = at(205000, Date.now() - 60000);
    assert.match(await guard([old]), /Context 205k tokens/, 'no compact seen: warns');
    await cg({ hook_event_name: 'PreCompact', session_id: sid });
    assert.equal(await guard([old]), '', 'prompt during or just after compact, boundary not yet written');
    assert.match(JSON.parse(await guard([old, at(201000, Date.now() + 60000)])).hookSpecificOutput.additionalContext, /Context 201k tokens/, 'a post-compact message counts again');
  } finally { rmSync(stamp, { force: true }); }
});

test('context-check: bank log nudge at turn 10/20 with no log, silent when a log newer than session start exists', async () => {
  const bank = tmp(), repo = mkrepo('nudge-proj'), logdir = join(bank, 'work', 'nudge-proj', 'log');
  const cg = (payload: Record<string, unknown>) => ccBank(payload, { ...process.env, MEMORY_BANK: bank });
  const turn = async (sid: string) => { const r = await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo }); assert.equal(r.status, 0); return r.stdout; };
  const sid = `nudge${process.pid}`, tf = join(tmpdir(), `bank-turns-${sid}`);
  rmSync(tf, { force: true });
  try {
    for (let i = 1; i <= 9; i++) assert.equal(await turn(sid), '', `turn ${i} silent`);
    const o10 = JSON.parse(await turn(sid));
    assert.equal(o10.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(o10.hookSpecificOutput.additionalContext, /10 user turns this session, no bank log written yet/);
    for (let i = 11; i <= 19; i++) assert.equal(await turn(sid), '', `turn ${i} silent`);
    assert.match(JSON.parse(await turn(sid)).hookSpecificOutput.additionalContext, /10 user turns this session/, 'turn 20 fires again');
  } finally { rmSync(tf, { force: true }); }
  const sid2 = `logged${process.pid}`, tf2 = join(tmpdir(), `bank-turns-${sid2}`);
  rmSync(tf2, { force: true });
  mkdirSync(logdir, { recursive: true });
  const lf = join(logdir, `${today()}-0100-a.md`);
  writeFileSync(lf, 'log');
  const fut = new Date(Date.now() + 60000); utimesSync(lf, fut, fut);
  try {
    writeFileSync(tf2, `9 ${Date.now()}`);
    assert.equal(await turn(sid2), '', 'turn 10 silent with session-fresh log');
  } finally { rmSync(tf2, { force: true }); }
  rmSync(lf, { force: true });
});

test('context-check: turn counter only on UserPromptSubmit; token warn path unchanged alongside it', async () => {
  const bank = tmp(), repo = mkrepo('turn-only-proj');
  const sid = `stopsid${process.pid}`, tf = join(tmpdir(), `bank-turns-${sid}`);
  rmSync(tf, { force: true });
  const cg = (payload: Record<string, unknown>) => ccBank(payload, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2' });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await cg({ hook_event_name: 'Stop', stop_hook_active: true, session_id: sid, cwd: repo, tokens: 1000 })).stdout, '');
    assert.equal((await cg({ hook_event_name: 'PreCompact', session_id: sid, cwd: repo })).stdout.includes('user turns'), false);
    assert.equal((await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo, tokens: 1000 })).stdout, '', 'turn 1 silent: Stop/PreCompact did not advance turn count');
    const ctx = JSON.parse((await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo, tokens: 205000 })).stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /2 user turns this session, no bank log written yet/);
    assert.match(ctx, /Context 205k tokens/);
  } finally { rmSync(tf, { force: true }); }
});

test('context-check: turn 10 nudge plus 200k token warning print one JSON envelope with both texts', async () => {
  const bank = tmp(), repo = mkrepo('both-proj'), f = join(tmp(), 't.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 204990, cache_creation_input_tokens: 0 } } }) + '\n');
  const cg = (payload: Record<string, unknown>) => ccBank(payload, { ...process.env, MEMORY_BANK: bank });
  const sid = `both${process.pid}`, tf = join(tmpdir(), `bank-turns-${sid}`);
  rmSync(tf, { force: true });
  try {
    for (let i = 1; i <= 9; i++) assert.equal((await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo })).stdout, '', `turn ${i} silent`);
    const r = await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo, transcript_path: f });
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /10 user turns this session, no bank log written yet/);
    assert.match(ctx, /Context 205k tokens/);
  } finally { rmSync(tf, { force: true }); }
});

test('context-check: opencode tokens message carries the context-check: prefix, Claude message carries none', async () => {
  const cc = (h: Record<string, unknown>) => ccBank({ session_id: `pfx${process.pid}`, tokens: 260000, ...h });
  const ctx = (r: RunBankResult) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx(await cc({ hook_event_name: 'opencode' })), /^context-check: Context 260k tokens\. Write bank log/);
  assert.match(ctx(await cc({ hook_event_name: 'UserPromptSubmit' })), /^Context 260k tokens\./);
});

test('context-check: empty, malformed and non-object stdin print nothing and exit 0', async () => {
  for (const input of ['', '{bad', 'null', '"é\n"', '[]']) {
    const r = await ccBank(input);
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(r.stdout, '', JSON.stringify(input));
  }
});

test('context-check: BANK_CTX_WARN_TOKENS=1000 warns on a 10k-token transcript', async () => {
  const f = join(tmp(), 't.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 9990, cache_creation_input_tokens: 0 } } }) + '\n');
  const cg = (env: Record<string, string>) => ccBank({ hook_event_name: 'UserPromptSubmit', transcript_path: f, session_id: `warnenv${process.pid}${Math.random()}`.replace('.', '') }, ccEnv(env));
  assert.equal((await cg({})).stdout, '');
  assert.match(JSON.parse((await cg({ BANK_CTX_WARN_TOKENS: '1000' })).stdout).hookSpecificOutput.additionalContext, /Context 10k tokens/);
});

test('context-check: BANK_TURN_NUDGE_TURNS=2 nudges on turn 2 and the message says "2 user turns"', async () => {
  const bank = tmp(), repo = mkrepo('nudge2-proj');
  const cg = (payload: Record<string, unknown>) => ccBank(payload, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2' });
  const turn = async (sid: string) => { const r = await cg({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo }); assert.equal(r.status, 0); return r.stdout; };
  const sid = `nudge2${process.pid}`, tf = join(tmpdir(), `bank-turns-${sid}`);
  rmSync(tf, { force: true });
  try {
    assert.equal(await turn(sid), '', 'turn 1 silent');
    assert.match(JSON.parse(await turn(sid)).hookSpecificOutput.additionalContext, /2 user turns this session, no bank log written yet/);
    assert.equal(await turn(sid), '', 'turn 3 silent');
    assert.match(JSON.parse(await turn(sid)).hookSpecificOutput.additionalContext, /2 user turns this session/, 'turn 4 fires again');
  } finally { rmSync(tf, { force: true }); }
});

test('context-check: the turn nudge counts opencode calls, the bank decides the threshold', async () => {
  const bank = tmp(), repo = mkrepo('nudge-cli-proj');
  const cg = (payload: Record<string, unknown>) => ccBank(payload, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '3' });
  const sid = `nudge-opencode${process.pid}`, tf = join(tmpdir(), `bank-turns-${sid}`);
  rmSync(tf, { force: true });
  try {
    for (let i = 1; i <= 2; i++) assert.equal((await cg({ hook_event_name: 'opencode', session_id: sid, cwd: repo, tokens: 1000 })).stdout, '', `opencode turn ${i} silent below the threshold`);
    const ctx = JSON.parse((await cg({ hook_event_name: 'opencode', session_id: sid, cwd: repo, tokens: 1000 })).stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /3 user turns this session, no bank log written yet/, 'opencode');
    assert.doesNotMatch(ctx, /Context \d+k tokens/, 'below warn_tokens: no token warning');
  } finally { rmSync(tf, { force: true }); }
  const sidNoTok = `nudge-notok${process.pid}`, tfNoTok = join(tmpdir(), `bank-turns-${sidNoTok}`);
  rmSync(tfNoTok, { force: true });
  try {
    for (let i = 1; i <= 2; i++) await cg({ hook_event_name: 'opencode', session_id: sidNoTok, cwd: repo });
    assert.match(JSON.parse((await cg({ hook_event_name: 'opencode', session_id: sidNoTok, cwd: repo })).stdout).hookSpecificOutput.additionalContext, /3 user turns/, 'opencode without tokens still counts');
  } finally { rmSync(tfNoTok, { force: true }); }
});

test('context-check: opencode warns once per session until PreCompact, below warn threshold stays silent', async () => {
  const sid = `oconce${process.pid}`, stamp = join(tmpdir(), `bank-ctx-compact-${sid}`);
  rmSync(markerOf(sid), { force: true });
  const cg = (h: Record<string, unknown>) => ccBank({ hook_event_name: 'opencode', session_id: sid, ...h });
  try {
    assert.equal((await cg({ tokens: 254999 })).stdout, '', 'below 255k opencode warn threshold stays silent');
    const first = await cg({ tokens: 255000 });
    assert.equal(first.status, 0);
    assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /^context-check: Context 255k tokens\. Write bank log/);
    assert.equal((await cg({ tokens: 255000 })).stdout, '', 'second consecutive opencode call is silent');
    const pc = await ccBank({ hook_event_name: 'PreCompact', session_id: sid });
    assert.equal(pc.status, 0);
    assert.match(JSON.parse((await cg({ tokens: 256000 })).stdout).hookSpecificOutput.additionalContext, /context-check: Context 256k tokens/);
  } finally {
    cleanup(sid);
    rmSync(stamp, { force: true });
  }
});

test('context-check: lead opencode handoff warns once per session until PreCompact', async () => {
  const bank = tmp(), handle = `term_oc_lead_${process.pid}`, sid = `oclead${process.pid}`, stamp = join(tmpdir(), `bank-ctx-compact-${sid}`);
  writeRoleEntry(handle, 'lead', { bank });
  rmSync(markerOf(sid), { force: true });
  const cg = (h: Record<string, unknown>) => ccBank({ hook_event_name: 'opencode', session_id: sid, ...h }, { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: handle });
  try {
    assert.equal((await cg({ tokens: 299999 })).stdout, '', 'below 300k opencode lead_handoff_tokens stays silent');
    const first = await cg({ tokens: 300000 });
    assert.equal(first.status, 0);
    assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /^context-check: Context 300k tokens, past the lead limit\. HANDOFF REQUIRED/);
    assert.equal((await cg({ tokens: 300000 })).stdout, '', 'second consecutive opencode call is silent');
    await ccBank({ hook_event_name: 'PreCompact', session_id: sid }, { ...process.env, MEMORY_BANK: bank });
    assert.match(JSON.parse((await cg({ tokens: 301000 })).stdout).hookSpecificOutput.additionalContext, /Context 301k tokens, past the lead limit/);
  } finally {
    cleanup(sid);
    rmSync(stamp, { force: true });
  }
});

test('context-check: opencode call at a nudge turn after a warning prints the turn nudge without the size warning', async () => {
  const bank = tmp(), repo = mkrepo('oc-nudge'), sid = `ocnudge${process.pid}`;
  rmSync(markerOf(sid), { force: true });
  const cg = (h: Record<string, unknown>) => ccBank({ hook_event_name: 'opencode', session_id: sid, cwd: repo, ...h }, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2' });
  try {
    assert.match(JSON.parse((await cg({ tokens: 255000 })).stdout).hookSpecificOutput.additionalContext, /Context 255k tokens/);
    const second = await cg({ tokens: 255000 });
    assert.equal(second.status, 0);
    const ctx = JSON.parse(second.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /2 user turns this session, no bank log written yet/);
    assert.doesNotMatch(ctx, /Context \d+k tokens/, 'no repeated context warning');
  } finally {
    cleanup(sid);
  }
});

test('context-check: unreadable transcript produces no warning and exits 0; later readable transcript warns', async () => {
  const dirAsFile = tmp(), good = join(tmp(), 'good.jsonl'), sid = `unread${process.pid}`;
  writeFileSync(good, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 204990, cache_creation_input_tokens: 0 } } }) + '\n');
  const r1 = await ccBank({ hook_event_name: 'UserPromptSubmit', transcript_path: dirAsFile, session_id: sid });
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, '');
  const r2 = await ccBank({ hook_event_name: 'UserPromptSubmit', transcript_path: good, session_id: sid });
  assert.equal(r2.status, 0);
  assert.match(JSON.parse(r2.stdout).hookSpecificOutput.additionalContext, /Context 205k tokens/);
});

test('context-check: invalid event stdin or invalid transcript lines produce no warning and exit 0; later valid input warns', async () => {
  const badTr = join(tmp(), 'bad.jsonl'), goodTr = join(tmp(), 'good.jsonl'), sid = `inval${process.pid}`;
  writeFileSync(badTr, '{not json\n{"type":"assistant"}\n');
  writeFileSync(goodTr, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 204990, cache_creation_input_tokens: 0 } } }) + '\n');
  for (const input of ['{not json', '[]', JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: badTr, session_id: sid })]) {
    const r = await ccBank(input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  const ok = await ccBank({ hook_event_name: 'UserPromptSubmit', transcript_path: goodTr, session_id: sid });
  assert.equal(ok.status, 0);
  assert.match(JSON.parse(ok.stdout).hookSpecificOutput.additionalContext, /Context 205k tokens/);
});

test('context-check: worker role skips turn nudge, lead still receives it', async () => {
  const bank = tmp(), repo = mkrepo('cc-role');
  writeRoleEntry('term_w', 'researcher', { bank });
  writeRoleEntry('term_l', 'lead', { bank });
  const sidW = `ccw${process.pid}`, sidL = `ccl${process.pid}`;
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal((await ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sidW, cwd: repo }, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2', ORCA_TERMINAL_HANDLE: 'term_w' })).stdout, '');
    }
    assert.equal((await ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sidL, cwd: repo }, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2', ORCA_TERMINAL_HANDLE: 'term_l' })).stdout, '');
    const r = await ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sidL, cwd: repo }, { ...process.env, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2', ORCA_TERMINAL_HANDLE: 'term_l' });
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /2 user turns this session/);
  } finally {
    rmSync(join(tmpdir(), `bank-turns-${sidW}`), { force: true });
    rmSync(join(tmpdir(), `bank-turns-${sidL}`), { force: true });
  }
});

test('context-check: reviewer bot skips turn nudge without handle; dispatcher bot receives it', async () => {
  const bank = tmp(), home = tmp(), revCwd = join(home, '.orca', 'bots', 'reviewer'), dispCwd = join(home, '.orca', 'bots', 'dispatcher');
  mkdirSync(revCwd, { recursive: true });
  mkdirSync(dispCwd, { recursive: true });
  const sidRev = `ccbotrev${process.pid}`, sidDisp = `ccbotdisp${process.pid}`;
  const envBase = { ...process.env, HOME: home, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2', ORCA_TERMINAL_HANDLE: '' };
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal((await ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sidRev, cwd: revCwd }, envBase)).stdout, '');
    }
    assert.equal((await ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sidDisp, cwd: dispCwd }, envBase)).stdout, '');
    assert.equal(existsSync(join(tmpdir(), `bank-turns-${sidRev}`)), false);
    assert.equal(existsSync(join(tmpdir(), `bank-turns-${sidDisp}`)), true);
  } finally {
    rmSync(join(tmpdir(), `bank-turns-${sidRev}`), { force: true });
    rmSync(join(tmpdir(), `bank-turns-${sidDisp}`), { force: true });
  }
});

test('context-check: a bot.json-only bot folder behaves like a bank-bot.json bot and is not a worker', async () => {
  const bank = tmp(), home = tmp();
  const managed = join(home, '.orca', 'bots', 'demo'), plain = join(home, '.orca', 'bots', 'plain');
  for (const d of [managed, plain]) {
    mkdirSync(d, { recursive: true });
    g(d, 'init', '-q');
    g(d, 'commit', '-q', '--allow-empty', '-m', 'i');
  }
  writeFileSync(join(managed, 'bank-bot.json'), '{}');
  writeFileSync(join(plain, 'bot.json'), '{}');
  const envBase = { ...process.env, HOME: home, MEMORY_BANK: bank, BANK_TURN_NUDGE_TURNS: '2', ORCA_TERMINAL_HANDLE: '' };
  const managedSid = `ccbjmanaged${process.pid}`, plainSid = `ccbjplain${process.pid}`;
  try {
    for (const [cwd, sid] of [[managed, managedSid], [plain, plainSid]]) {
      const run = () => ccBank({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd }, envBase);
      assert.equal((await run()).stdout, '', `${cwd} turn 1 silent`);
      const second = await run();
      assert.equal(second.status, 0, second.stderr);
      assert.match(JSON.parse(second.stdout).hookSpecificOutput.additionalContext, /2 user turns this session, no bank log written yet/, cwd);
      assert.equal(existsSync(join(tmpdir(), `bank-turns-${sid}`)), true, cwd);
    }
  } finally {
    for (const sid of [managedSid, plainSid]) rmSync(join(tmpdir(), `bank-turns-${sid}`), { force: true });
  }
});

const usage = (tok: number) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { usage: { input_tokens: 10, cache_read_input_tokens: tok - 10, cache_creation_input_tokens: 0 } } });

const cleanup = (sid: string) => { rmSync(markerOf(sid), { force: true }); rmSync(dispatchMarkerOf(sid), { force: true }); rmSync(join(tmpdir(), `bank-turns-${sid.replace(/\W/g, '')}`), { force: true }); };

function sessionsFor(roles: string[]) {
  const bank = tmp(), repo = mkrepo('cc-lead'), d = tmp(), f = join(d, 't.jsonl');
  for (const role of roles) writeRoleEntry(`term_${role}`, role, { bank });
  const run = (role: string, h: Record<string, unknown>, tok: number, env: Record<string, string> = {}) => {
    writeFileSync(f, usage(tok) + '\n');
    return ccBank({ transcript_path: f, cwd: repo, ...h }, { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: `term_${role}`, ...env });
  };
  return run;
}

test('context-check: a lead past 220k gets the handoff warning on UserPromptSubmit even when BANK_CTX_WARN_TOKENS disables the main warning', async () => {
  const run = sessionsFor(['lead']);
  const sid = `lead-ups${process.pid}`, h = { hook_event_name: 'UserPromptSubmit', session_id: sid };
  try {
    assert.equal((await run('lead', h, 210000)).stdout, '', 'silent below 220k lead threshold');
    const r = await run('lead', h, 225000, { BANK_CTX_WARN_TOKENS: '1000000000' });
    assert.equal(r.status, 0);
    const msg = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(msg, /Context 225k tokens/);
    assert.match(msg, /Handoff at context limit/);
    assert.doesNotMatch(msg, /\/handoff and \/compact/, 'lead does not get non-lead compact message');
    assert.match(JSON.parse((await run('lead', h, 5000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '1000' })).stdout).hookSpecificOutput.additionalContext, /Context 5k tokens/, 'lead key env override');
  } finally {
    cleanup(sid);
  }
});

test('context-check: a lead past 220k is blocked once on Stop without stop_hook_active, then silent', async () => {
  const run = sessionsFor(['lead']);
  const sid = `lead-stop${process.pid}`, h = { hook_event_name: 'Stop', session_id: sid };
  try {
    assert.equal((await run('lead', h, 210000)).stdout, '', 'below the lead limit');
    const r = await run('lead', h, 225000);
    assert.equal(r.status, 0);
    const reply = JSON.parse(r.stdout);
    assert.equal(reply.decision, 'block');
    assert.match(reply.reason, /Handoff at context limit/);
    assert.equal((await run('lead', { ...h, stop_hook_active: true }, 225000)).stdout, '', 'the continued turn stops without a second block');
    assert.equal((await run('lead', h, 225000)).stdout, '', 'once per session');
  } finally {
    cleanup(sid);
  }
});

test('context-check: dispatcher and other main sessions keep the old warning and never see the handoff text', async () => {
  const run = sessionsFor(['dispatcher', 'brainstormer']);
  for (const role of ['dispatcher', 'brainstormer']) {
    const sid = `main-${role}${process.pid}`, ups = { hook_event_name: 'UserPromptSubmit', session_id: sid };
    const msg = JSON.parse((await run(role, ups, 205000)).stdout).hookSpecificOutput.additionalContext;
    assert.match(msg, /Context 205k tokens\. Write bank log, then ask user to run \/handoff and \/compact\./);
    assert.doesNotMatch(msg, /Handoff at context limit/);
    assert.equal((await run(role, ups, 205000, { BANK_CTX_WARN_TOKENS: '1000000000' })).stdout, '', 'the main key still governs a non-lead');
    assert.equal((await run(role, ups, 205000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '1000', BANK_CTX_WARN_TOKENS: '1000000000' })).stdout, '', 'the lead key never reaches a non-lead');
    assert.equal((await run(role, { hook_event_name: 'Stop', session_id: sid }, 205000)).stdout, '', 'Stop outside a hook loop stays silent');
    const loop = JSON.parse((await run(role, { hook_event_name: 'Stop', session_id: sid, stop_hook_active: true }, 205000)).stdout);
    assert.equal(loop.hookSpecificOutput.hookEventName, 'Stop');
    assert.doesNotMatch(loop.hookSpecificOutput.additionalContext, /Handoff at context limit/);
    cleanup(sid);
  }
});

test('context-check: a lead past 220k gets the handoff warning mid-turn on PostToolUse, once, and a later Stop stays silent', async () => {
  const run = sessionsFor(['lead']);
  const sid = `lead-ptu${process.pid}`, h = { hook_event_name: 'PostToolUse', session_id: sid };
  try {
    assert.equal((await run('lead', h, 210000)).stdout, '');
    const r = await run('lead', h, 225000);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PostToolUse');
    assert.match(out.additionalContext, /Context 225k tokens/);
    assert.match(out.additionalContext, /Handoff at context limit/);
    assert.equal((await run('lead', h, 225000)).stdout, '', 'once per session');
    assert.equal((await run('lead', { hook_event_name: 'Stop', session_id: sid }, 225000)).stdout, '', 'Stop does not warn again');
  } finally {
    cleanup(sid);
  }
});

test('context-check: a lead subagent PostToolUse (agent_id) is silent and leaves no mark, the lead call still warns once', async () => {
  const run = sessionsFor(['lead']);
  const sid = `lead-sub${process.pid}`, h = { hook_event_name: 'PostToolUse', session_id: sid };
  try {
    assert.equal((await run('lead', { ...h, agent_id: 'a1' }, 225000)).stdout, '');
    assert.equal(existsSync(markerOf(sid)), false);
    assert.match(JSON.parse((await run('lead', h, 225000)).stdout).hookSpecificOutput.additionalContext, /Context 225k tokens/);
    assert.equal((await run('lead', h, 225000)).stdout, '', 'once per session');
  } finally {
    cleanup(sid);
  }
});

test('context-check: lead key env override fires mid-turn on PostToolUse at low tokens', async () => {
  const run = sessionsFor(['lead']);
  const sid = `lead-ptuenv${process.pid}`;
  try {
    assert.match(JSON.parse((await run('lead', { hook_event_name: 'PostToolUse', session_id: sid }, 5000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '1000' })).stdout).hookSpecificOutput.additionalContext, /Context 5k tokens/);
  } finally {
    cleanup(sid);
  }
});

test('context-check: PostToolUse is silent for non-lead main sessions and worker roles', async () => {
  const run = sessionsFor(['dispatcher', 'brainstormer', 'researcher']);
  for (const role of ['dispatcher', 'brainstormer', 'researcher']) {
    const sid = `ptu-${role}${process.pid}`, h = { hook_event_name: 'PostToolUse', session_id: sid };
    try {
      assert.equal((await run(role, h, 225000)).stdout, '');
      assert.equal((await run(role, h, 225000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '1000' })).stdout, '');
    } finally {
      cleanup(sid);
    }
  }
});

test('context-check: parses agy PLANNER_RESPONSE tokens and created_at post-compact cutoff', async () => {
  const bank = tmp(), repo = mkrepo('cc-agy-tr'), f = join(tmp(), 'transcript.jsonl');
  const sid = `agy-tr-${process.pid}`;
  const stamp = join(tmpdir(), `bank-ctx-compact-${sid.replace(/\W/g, '')}`);
  const planner = (tok: number, ms: number) => JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(ms).toISOString(), input_tokens: 1000, cache_read_tokens: tok - 1000 });
  const run = (lines: string[], h: Record<string, unknown>) => {
    writeFileSync(f, lines.join('\n') + '\n');
    return ccBank({ transcript_path: f, session_id: sid, cwd: repo, ...h }, { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: 'term_agy_l' });
  };
  writeRoleEntry('term_agy_l', 'lead', { bank });
  rmSync(stamp, { force: true });
  try {
    assert.equal((await run([planner(210000, Date.now())], { hook_event_name: 'PostToolUse' })).stdout, '', 'below 220k lead threshold');
    const old = planner(225000, Date.now() - 60000);
    const over = await run([old], { hook_event_name: 'PostToolUse' });
    assert.equal(over.status, 0);
    assert.match(JSON.parse(over.stdout).hookSpecificOutput.additionalContext, /Context 225k tokens/);
    cleanup(sid);
    await ccBank({ hook_event_name: 'PreCompact', session_id: sid }, { ...process.env, MEMORY_BANK: bank });
    assert.equal((await run([old], { hook_event_name: 'PostToolUse' })).stdout, '', 'created_at older than PreCompact is ignored');
    const newer = await run([old, planner(221000, Date.now() + 60000)], { hook_event_name: 'PostToolUse' });
    assert.match(JSON.parse(newer.stdout).hookSpecificOutput.additionalContext, /Context 221k tokens/);
  } finally {
    cleanup(sid);
    rmSync(stamp, { force: true });
  }
});

test('context-check: kickoff prompts mark a session as lead across PostToolUse and Stop without role-map handle; casual mentions do not', async () => {
  const bank = tmp(), repo = mkrepo('cc-kickoff'), f = join(tmp(), 't.jsonl');
  writeFileSync(f, usage(225000) + '\n');
  const run = (sid: string, h: Record<string, unknown>) => ccBank({ transcript_path: f, session_id: sid, cwd: repo, ...h }, { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: '' });
  const kickoffs = [
    ['owner', '/lead lbf-327 cheap'],
    ['bot', 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.'],
  ];
  for (const [kind, prompt] of kickoffs) {
    const sid = `kick-${kind}-${process.pid}`;
    try {
      const ups = await run(sid, { hook_event_name: 'UserPromptSubmit', prompt });
      assert.equal(ups.status, 0);
      assert.match(JSON.parse(ups.stdout).hookSpecificOutput.additionalContext, /Handoff at context limit/, `${kind} kickoff prompt warns as lead`);
      const ptu = await run(sid, { hook_event_name: 'PostToolUse' });
      assert.match(JSON.parse(ptu.stdout).hookSpecificOutput.additionalContext, /Handoff at context limit/, `${kind} PostToolUse persists lead role`);
      cleanup(sid);
      const stop = await run(sid, { hook_event_name: 'Stop' });
      assert.equal(JSON.parse(stop.stdout).decision, 'block', `${kind} Stop blocks as lead`);
    } finally {
      cleanup(sid);
    }
  }
  const casual = [
    ['mid-slash', 'Please inspect /lead behavior later'],
    ['mid-skill', 'Edit prompts/commands/lead/SKILL.md to clarify handoff'],
  ];
  for (const [kind, prompt] of casual) {
    const sid = `casual-${kind}-${process.pid}`;
    try {
      const ups = await run(sid, { hook_event_name: 'UserPromptSubmit', prompt });
      assert.doesNotMatch(JSON.parse(ups.stdout).hookSpecificOutput.additionalContext, /Handoff at context limit/, `${kind} must not mark lead`);
      assert.equal((await run(sid, { hook_event_name: 'PostToolUse' })).stdout, '', `${kind} PostToolUse stays silent`);
      assert.equal((await run(sid, { hook_event_name: 'Stop' })).stdout, '', `${kind} Stop stays silent`);
    } finally {
      cleanup(sid);
    }
  }
  const sidHandle = `kick-handle-${process.pid}`, handle = `term_kick_${process.pid}`;
  try {
    const r = await ccBank(
      { transcript_path: f, session_id: sidHandle, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: '/lead lbf-327 cheap' },
      { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: handle },
    );
    assert.equal(r.status, 0);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Handoff at context limit/);
    const roleFile = join(bank, '.cache', 'role-map', `${handle}.json`);
    assert.equal(existsSync(roleFile), true, 'role-map entry written for unregistered Orca handle');
  } finally {
    cleanup(sidHandle);
  }
});

test('context-check: per-CLI thresholds apply for explicit cli, inferred signals, and fallback', async () => {
  const bank = tmp(), fClaude = join(tmp(), 'claude.jsonl'), fAgy = join(tmp(), 'agy.jsonl');
  const writeClaude = (tok: number) => writeFileSync(fClaude, usage(tok) + '\n');
  const writeAgy = (tok: number) => writeFileSync(fAgy, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: tok - 1000 }) + '\n');
  writeRoleEntry('term_cli_lead', 'lead', { bank });
  const run = async (payload: Record<string, unknown>, lead = false) => {
    const sid = `cli-${Math.random()}`.replace('.', '');
    const env: NodeJS.ProcessEnv = { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: lead ? 'term_cli_lead' : '' };
    const r = await ccBank({ session_id: sid, ...payload }, env);
    cleanup(sid);
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const cases: Array<[string, Record<string, unknown>, number, number]> = [
    ['explicit claude', { hook_event_name: 'UserPromptSubmit', cli: 'claude' }, 187000, 220000],
    ['explicit agy', { hook_event_name: 'UserPromptSubmit', cli: 'agy' }, 187000, 220000],
    ['explicit opencode', { hook_event_name: 'UserPromptSubmit', cli: 'opencode' }, 255000, 300000],
    ['inferred opencode event', { hook_event_name: 'opencode' }, 255000, 300000],
    ['fallback tokens', { hook_event_name: 'UserPromptSubmit' }, 187000, 220000],
  ];
  for (const [label, base, warnAt, leadAt] of cases) {
    assert.equal(await run({ ...base, tokens: warnAt - 1 }), '', `${label} ordinary silent at ${warnAt - 1}`);
    assert.match(JSON.parse(await run({ ...base, tokens: warnAt })).hookSpecificOutput.additionalContext, /Context \d+k tokens/, `${label} ordinary warns at ${warnAt}`);
    assert.equal(await run({ ...base, tokens: leadAt - 1 }, true), '', `${label} lead silent at ${leadAt - 1}`);
    assert.match(JSON.parse(await run({ ...base, tokens: leadAt }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/, `${label} lead warns at ${leadAt}`);
  }
  writeClaude(186999);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fClaude }), '', 'inferred claude assistant silent at 186999');
  writeClaude(187000);
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fClaude })).hookSpecificOutput.additionalContext, /Context 187k tokens/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fClaude, cli: 'opencode' }), '', 'explicit cli overrides inferred assistant transcript');
  writeClaude(219999);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fClaude }, true), '', 'inferred claude lead silent at 219999');
  writeClaude(220000);
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fClaude }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  writeAgy(186999);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fAgy }), '', 'inferred agy PLANNER_RESPONSE silent at 186999');
  writeAgy(187000);
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fAgy })).hookSpecificOutput.additionalContext, /Context 187k tokens/);
  writeAgy(219999);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fAgy }, true), '', 'inferred agy lead silent at 219999');
  writeAgy(220000);
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fAgy }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
});

test('context-check: env overrides follow per-CLI > generic > default precedence and warn_ratio scales ordinary warn', async () => {
  const bank = tmp();
  writeRoleEntry('term_env_lead', 'lead', { bank });
  const run = async (payload: Record<string, unknown>, env: Record<string, string>, lead = false) => {
    const sid = `env-${Math.random()}`.replace('.', '');
    const r = await ccBank(
      { session_id: sid, ...payload },
      { ...process.env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: lead ? 'term_env_lead' : '', ...env },
    );
    cleanup(sid);
    assert.equal(r.status, 0);
    return r.stdout;
  };
  assert.equal(await run({ hook_event_name: 'opencode', tokens: 199999 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000' }, true), '', 'generic lead env overrides opencode default');
  assert.match(JSON.parse(await run({ hook_event_name: 'opencode', tokens: 200000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000' }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  assert.equal(await run({ hook_event_name: 'opencode', tokens: 249999 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '250000' }, true), '', 'per-CLI opencode env overrides generic lead env');
  assert.match(JSON.parse(await run({ hook_event_name: 'opencode', tokens: 250000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '250000' }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 149999 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_CLAUDE: '150000' }, true), '', 'per-CLI claude env overrides generic');
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 150000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_CLAUDE: '150000' }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', cli: 'agy', tokens: 159999 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_AGY: '160000' }, true), '', 'per-CLI agy env overrides generic');
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', cli: 'agy', tokens: 160000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_AGY: '160000' }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 109999 }, { BANK_CTX_WARN_RATIO: '0.5' }), '', 'warn_ratio 0.5 sets claude ordinary warn to 110k');
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 110000 }, { BANK_CTX_WARN_RATIO: '0.5' })).hookSpecificOutput.additionalContext, /Context 110k tokens/);
  assert.equal(await run({ hook_event_name: 'opencode', tokens: 149999 }, { BANK_CTX_WARN_RATIO: '0.5' }), '', 'warn_ratio 0.5 sets opencode ordinary warn to 150k');
  assert.match(JSON.parse(await run({ hook_event_name: 'opencode', tokens: 150000 }, { BANK_CTX_WARN_RATIO: '0.5' })).hookSpecificOutput.additionalContext, /Context 150k tokens/);
  assert.equal((await run({ hook_event_name: 'opencode', tokens: 149999 }, { BANK_CTX_WARN_RATIO: '0.5', BANK_CTX_WARN_TOKENS: '120000' })).length > 0, true, 'BANK_CTX_WARN_TOKENS overrides computed ratio');
  const fCb = join(tmp(), 'cb.jsonl');
  writeFileSync(fCb, JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens: 150000 } }) + '\n');
  assert.equal((await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fCb }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_CLAUDE: '150000' }, true)).includes('HANDOFF REQUIRED'), true, 'compact_boundary resolves claude when h.cli is absent');
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', transcript_path: fCb }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '100000', BANK_CTX_LEAD_HANDOFF_TOKENS_CLAUDE: '150001' }, true), '', 'compact_boundary stays silent below BANK_CTX_LEAD_HANDOFF_TOKENS_CLAUDE');
  assert.equal(await run({ hook_event_name: 'opencode', tokens: 199999 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '0' }, true), '', 'zero per-CLI env falls through to generic lead env');
  assert.match(JSON.parse(await run({ hook_event_name: 'opencode', tokens: 200000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '200000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '0' }, true)).hookSpecificOutput.additionalContext, /HANDOFF REQUIRED/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 186999 }, { BANK_CTX_WARN_TOKENS: 'abc' }), '', 'non-numeric BANK_CTX_WARN_TOKENS falls through to default');
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 187000 }, { BANK_CTX_WARN_TOKENS: 'abc' })).hookSpecificOutput.additionalContext, /Context 187k tokens/);
  assert.equal(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 186999 }, { BANK_CTX_WARN_RATIO: '-1' }), '', 'negative BANK_CTX_WARN_RATIO falls through to default');
  assert.match(JSON.parse(await run({ hook_event_name: 'UserPromptSubmit', cli: 'claude', tokens: 187000 }, { BANK_CTX_WARN_RATIO: '-1' })).hookSpecificOutput.additionalContext, /Context 187k tokens/);
});

test('context-check: subagent call, lead, active worker and ordinary session are told apart in that order', async () => {
  const bank = tmp(), log = join(tmp(), 'orca.log'), repo = mkrepo('cc-kinds');
  const leadH = `term_kind_lead_${process.pid}`, workerH = `term_kind_worker_${process.pid}`, roleH = `term_kind_role_${process.pid}`, doneH = `term_kind_done_${process.pid}`;
  writeRoleEntry(leadH, 'lead', { bank });
  writeRoleEntry(roleH, 'implementer', { bank });
  const env = {
    FAKE_ORCA_LOG: log,
    FAKE_ORCA_WORKERS: orcaWorkers([
      activeWorker(leadH), activeWorker(workerH), activeWorker(roleH),
      { dispatchStatus: 'completed', agentTerminalHandle: doneH },
    ]),
  };
  const ids: string[] = [];
  const nextSid = (tag: string) => { const sid = `kind-${tag}-${process.pid}-${ids.length}`; ids.push(sid); return sid; };
  const run = (tag: string, h: Record<string, unknown>, extra: Record<string, string> = {}) => ccRun(bank, { hook_event_name: 'UserPromptSubmit', cwd: repo, session_id: nextSid(tag), ...h }, { ...env, ...extra });
  try {
    const subSid = nextSid('sub');
    const sub = await ccRun(bank, { hook_event_name: 'PostToolUse', session_id: subSid, tokens: 225000, agent_id: 'a1' }, { ...env, ORCA_TERMINAL_HANDLE: leadH });
    assert.equal(sub.status, 0);
    assert.equal(sub.stdout, '');
    assert.equal(existsSync(markerOf(subSid)), false, 'subagent call leaves no mark');
    assert.equal(existsSync(dispatchMarkerOf(subSid)), false, 'subagent call writes no dispatch cache');
    assert.equal(existsSync(log), false, 'subagent call asks Orca nothing');

    const lead = await run('lead', { tokens: 225000 }, { ORCA_TERMINAL_HANDLE: leadH });
    assert.match(JSON.parse(lead.stdout).hookSpecificOutput.additionalContext, /past the lead limit\. HANDOFF REQUIRED/);

    const noRole = await run('worker', { tokens: 225000 }, { ORCA_TERMINAL_HANDLE: workerH });
    assert.match(JSON.parse(noRole.stdout).hookSpecificOutput.additionalContext, /past the worker limit\. HANDOFF REQUIRED/);

    const withRole = await run('role', { tokens: 225000 }, { ORCA_TERMINAL_HANDLE: roleH });
    assert.match(JSON.parse(withRole.stdout).hookSpecificOutput.additionalContext, /past the worker limit\. HANDOFF REQUIRED/);

    const ordinary = await run('ordinary', { tokens: 205000 });
    assert.match(JSON.parse(ordinary.stdout).hookSpecificOutput.additionalContext, /Context 205k tokens\. Write bank log, then ask user to run \/handoff and \/compact\./);

    const done = await run('done', { tokens: 225000 }, { ORCA_TERMINAL_HANDLE: doneH });
    const doneMsg = JSON.parse(done.stdout).hookSpecificOutput.additionalContext;
    assert.match(doneMsg, /Context 225k tokens\. Write bank log, then ask user to run \/handoff and \/compact\./);
    assert.doesNotMatch(doneMsg, /HANDOFF REQUIRED/);
  } finally {
    for (const id of ids) cleanup(id);
  }
});

test('context-check: a worker at the lead limit gets a self-contained worker handoff on Claude, agy and OpenCode, mid-turn, also with BANK_CTX_WARN_TOKENS high, once until PreCompact', async () => {
  const bank = tmp(), repo = mkrepo('cc-worker-msg');
  const handle = `term_worker_msg_${process.pid}`;
  const fClaude = join(tmp(), 'claude.jsonl'), fAgy = join(tmp(), 'agy.jsonl');
  const fClaudeLow = join(tmp(), 'claude-low.jsonl'), fAgyLow = join(tmp(), 'agy-low.jsonl');
  writeFileSync(fClaude, usage(225000) + '\n');
  writeFileSync(fClaudeLow, usage(219999) + '\n');
  writeFileSync(fAgy, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 224000 }) + '\n');
  writeFileSync(fAgyLow, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 218999 }) + '\n');
  const env = { FAKE_ORCA_WORKERS: orcaWorkers([activeWorker(handle)]), ORCA_TERMINAL_HANDLE: handle };
  const ids: string[] = [];
  const nextSid = (tag: string) => { const sid = `wmsg-${tag}-${process.pid}-${ids.length}`; ids.push(sid); return sid; };
  const run = (tag: string, h: Record<string, unknown>, extra: Record<string, string> = {}) => ccRun(bank, { hook_event_name: 'UserPromptSubmit', cwd: repo, ...h }, { ...env, ...extra });
  const ctxOf = (r: RunBankResult) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const completesTask = /If the unit in progress completes the task, send worker_done instead of a handoff/;
  try {
    const claudeLow = ctxOf(await run('claude-low', { session_id: nextSid('claude-low'), transcript_path: fClaudeLow }));
    assert.match(claudeLow, /^Context 220k tokens\. Write bank log/);
    assert.doesNotMatch(claudeLow, /HANDOFF REQUIRED/, 'claude candidate below the lead limit stays ordinary');
    const agyLow = ctxOf(await run('agy-low', { session_id: nextSid('agy-low'), transcript_path: fAgyLow }));
    assert.match(agyLow, /^Context 220k tokens\. Write bank log/);
    assert.doesNotMatch(agyLow, /HANDOFF REQUIRED/, 'agy candidate below the lead limit stays ordinary');
    const ocLow = ctxOf(await run('oc-low', { session_id: nextSid('oc-low'), hook_event_name: 'opencode', tokens: 299999 }));
    assert.match(ocLow, /^context-check: Context 300k tokens\. Write bank log/);
    assert.doesNotMatch(ocLow, /HANDOFF REQUIRED/, 'opencode candidate below the lead limit stays ordinary');

    const claudeR = await run('claude', { session_id: nextSid('claude'), transcript_path: fClaude });
    const claudeMsg = ctxOf(claudeR);
    assert.match(claudeMsg, /^Context 225k tokens, past the worker limit\. HANDOFF REQUIRED\./);
    assert.match(claudeMsg, /Do not start a new unit or compact\./);
    assert.match(claudeMsg, /Finish only the unit already in progress/);
    assert.match(claudeMsg, /\.bank-handoff\.md/);
    assert.match(claudeMsg, /Settled, Pending and Next/);
    assert.match(claudeMsg, /absolute path/);
    assert.match(claudeMsg, /orca orchestration send --type handoff --subject 'Worker handoff' --body/);
    assert.match(claudeMsg, /Wait for a fresh worker to take over/);
    assert.match(claudeMsg, completesTask, 'claude worker message covers a task that finishes in the unit in progress');
    assert.doesNotMatch(claudeMsg, /prompts\/commands\/lead\/SKILL\.md|Handoff at context limit/, 'worker message stands alone');

    const agyMsg = ctxOf(await run('agy', { session_id: nextSid('agy'), transcript_path: fAgy }));
    assert.match(agyMsg, /^Context 225k tokens, past the worker limit\. HANDOFF REQUIRED\./);
    assert.match(agyMsg, completesTask, 'agy worker message covers a task that finishes in the unit in progress');
    const ocMsg = ctxOf(await run('oc', { session_id: nextSid('oc'), hook_event_name: 'opencode', tokens: 300000 }));
    assert.match(ocMsg, /^context-check: Context 300k tokens, past the worker limit\. HANDOFF REQUIRED\./);
    assert.match(ocMsg, completesTask, 'opencode worker message covers a task that finishes in the unit in progress');

    const ptuMsg = ctxOf(await run('ptu', { session_id: nextSid('ptu'), hook_event_name: 'PostToolUse', tokens: 225000 }));
    assert.match(ptuMsg, /past the worker limit\. HANDOFF REQUIRED\./);

    const stopSid = nextSid('stop');
    const stop = await run('stop', { session_id: stopSid, hook_event_name: 'Stop', tokens: 225000 });
    assert.equal(stop.status, 0);
    const stopReply = JSON.parse(stop.stdout);
    assert.equal(stopReply.decision, 'block');
    assert.match(stopReply.reason, /past the worker limit\. HANDOFF REQUIRED\./);

    const warnSid = nextSid('warnhigh');
    assert.match(ctxOf(await run('warnhigh', { session_id: warnSid, tokens: 225000 }, { BANK_CTX_WARN_TOKENS: '1000000000' })), /past the worker limit/, 'BANK_CTX_WARN_TOKENS does not disable the worker handoff');
    const warnLow = ctxOf(await run('warnhigh', { session_id: warnSid, tokens: 190000 }, { BANK_CTX_WARN_TOKENS: '1000' }));
    assert.match(warnLow, /^Context 190k tokens\. Write bank log/, 'below the lead limit an Orca session gets the ordinary warning');
    assert.doesNotMatch(warnLow, /past the worker limit/, 'below the lead limit no worker handoff');

    assert.match(ctxOf(await run('override', { session_id: nextSid('override'), tokens: 5000 }, { BANK_CTX_LEAD_HANDOFF_TOKENS: '1000' })), /past the worker limit/, 'generic lead override applies to workers');

    const onceSid = nextSid('once');
    assert.match(ctxOf(await run('once', { session_id: onceSid, tokens: 225000 })), /past the worker limit/);
    assert.equal((await run('once', { session_id: onceSid, tokens: 225000 })).stdout, '', 'no repeat on the next prompt');
    assert.equal((await run('once', { session_id: onceSid, hook_event_name: 'PostToolUse', tokens: 225000 })).stdout, '', 'no repeat mid-turn');
    assert.equal((await run('once', { session_id: onceSid, hook_event_name: 'Stop', tokens: 225000 })).stdout, '', 'no repeat on Stop');
    await ccBank({ hook_event_name: 'PreCompact', session_id: onceSid }, { ...process.env, MEMORY_BANK: bank });
    assert.match(ctxOf(await run('once', { session_id: onceSid, tokens: 226000 })), /past the worker limit/, 'warns again after PreCompact');
  } finally {
    for (const id of ids) cleanup(id);
  }
});

test('context-check: Orca is asked only at or over the lead limit, once per session, and a failed or slow Orca leaves the session ordinary with exit 0', async () => {
  const bank = tmp(), repo = mkrepo('cc-orca-count');
  const inactiveH = `term_orca_inactive_${process.pid}`, activeH = `term_orca_active_${process.pid}`;
  const ids: string[] = [];
  const nextSid = (tag: string) => { const sid = `orac-${tag}-${process.pid}-${ids.length}`; ids.push(sid); return sid; };
  const run = (log: string, sid: string, h: Record<string, unknown>, extra: Record<string, string> = {}) => {
    const handle = extra.ORCA_TERMINAL_HANDLE || inactiveH;
    const workers = handle === activeH ? [activeWorker(activeH)] : [{ dispatchStatus: 'completed', agentTerminalHandle: inactiveH }];
    return ccRun(bank, { session_id: sid, cwd: repo, ...h }, { FAKE_ORCA_LOG: log, FAKE_ORCA_WORKERS: orcaWorkers(workers), ORCA_TERMINAL_HANDLE: handle, ...extra });
  };
  try {
    const logLow = join(tmp(), 'orca-low.log');
    const lowOut = await run(logLow, nextSid('low'), { hook_event_name: 'UserPromptSubmit', tokens: 205000 });
    assert.match(JSON.parse(lowOut.stdout).hookSpecificOutput.additionalContext, /^Context 205k tokens\. Write bank log/, 'potential worker below the lead limit keeps the ordinary warning');
    assert.equal(orcaCallCount(logLow), 0, 'no Orca call below the lead limit');

    const logInactive = join(tmp(), 'orca-inactive.log');
    const inactiveSid = nextSid('inactive');
    const first = await run(logInactive, inactiveSid, { hook_event_name: 'UserPromptSubmit', tokens: 225000 });
    assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /Context 225k tokens\. Write bank log/);
    assert.equal(orcaCallCount(logInactive), 1, 'one Orca call at the lead limit');
    for (let i = 0; i < 3; i++) {
      const ptu = await run(logInactive, inactiveSid, { hook_event_name: 'PostToolUse', tokens: 225000 });
      assert.equal(ptu.status, 0);
      assert.equal(ptu.stdout, '', `ordinary PostToolUse ${i + 1} stays silent`);
    }
    assert.equal(orcaCallCount(logInactive), 1, 'cached inactive dispatch is not asked again');

    const logActive = join(tmp(), 'orca-active.log');
    const activeSid = nextSid('active');
    const activeLow = await run(logActive, activeSid, { hook_event_name: 'UserPromptSubmit', tokens: 205000 }, { ORCA_TERMINAL_HANDLE: activeH });
    assert.match(JSON.parse(activeLow.stdout).hookSpecificOutput.additionalContext, /^Context 205k tokens\. Write bank log/, 'active worker below the lead limit keeps the ordinary warning');
    assert.equal(orcaCallCount(logActive), 0, 'active worker below the limit asks Orca nothing');
    assert.match(JSON.parse((await run(logActive, activeSid, { hook_event_name: 'UserPromptSubmit', tokens: 225000 }, { ORCA_TERMINAL_HANDLE: activeH })).stdout).hookSpecificOutput.additionalContext, /past the worker limit/);
    for (let i = 0; i < 3; i++) assert.equal((await run(logActive, activeSid, { hook_event_name: 'PostToolUse', tokens: 225000 }, { ORCA_TERMINAL_HANDLE: activeH })).stdout, '', `worker PostToolUse ${i + 1} repeats nothing`);
    assert.equal(orcaCallCount(logActive), 1, 'cached active dispatch is not asked again');

    const logFail = join(tmp(), 'orca-fail.log');
    const failSid = nextSid('fail');
    const fail = await run(logFail, failSid, { hook_event_name: 'UserPromptSubmit', tokens: 225000 }, { FAKE_ORCA_FAIL: '1' });
    assert.equal(fail.status, 0);
    assert.match(JSON.parse(fail.stdout).hookSpecificOutput.additionalContext, /Context 225k tokens\. Write bank log/);
    assert.equal((await run(logFail, failSid, { hook_event_name: 'PostToolUse', tokens: 225000 }, { FAKE_ORCA_FAIL: '1' })).stdout, '', 'ordinary PostToolUse stays silent after Orca failure');
    assert.equal(orcaCallCount(logFail), 1, 'cached failure is not asked again');

    const logSlow = join(tmp(), 'orca-slow.log');
    const slowSid = nextSid('slow');
    const slow = await run(logSlow, slowSid, { hook_event_name: 'UserPromptSubmit', tokens: 225000 }, { FAKE_ORCA_SLEEP: '1', BANK_ORCA_TIMEOUT_MS: '100' });
    assert.equal(slow.status, 0);
    assert.match(JSON.parse(slow.stdout).hookSpecificOutput.additionalContext, /Context 225k tokens\. Write bank log/);
    const after = await run(logSlow, slowSid, { hook_event_name: 'PostToolUse', tokens: 225000 }, { FAKE_ORCA_SLEEP: '1', BANK_ORCA_TIMEOUT_MS: '100' });
    assert.equal(after.status, 0);
    assert.equal(after.stdout, '', 'cached inactive timeout stays ordinary mid-turn');
    assert.equal(orcaCallCount(logSlow), 1, 'cached timeout is not asked again in the same turn');
  } finally {
    for (const id of ids) cleanup(id);
  }
});

test('context-check: dispatch results are re-checked at turn boundaries, so a completed dispatch turns ordinary and a later dispatch turns worker again', async () => {
  const bank = tmp(), repo = mkrepo('cc-orca-life'), log = join(tmp(), 'orca-life.log');
  const handle = `term_orca_life_${process.pid}`;
  const sid = `life-${process.pid}`;
  const run = (h: Record<string, unknown>, status: string) => ccRun(bank, { session_id: sid, cwd: repo, ...h }, {
    FAKE_ORCA_LOG: log,
    FAKE_ORCA_WORKERS: orcaWorkers([{ dispatchStatus: status, agentTerminalHandle: handle }]),
    ORCA_TERMINAL_HANDLE: handle,
  });
  const ctx = (r: RunBankResult) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  try {
    assert.match(ctx(await run({ hook_event_name: 'UserPromptSubmit', tokens: 225000 }, 'dispatched')), /past the worker limit/, 'active dispatch gets the worker handoff');
    assert.equal(orcaCallCount(log), 1);
    assert.equal((await run({ hook_event_name: 'PostToolUse', tokens: 225000 }, 'dispatched')).stdout, '', 'a warned worker repeats nothing mid-turn');
    assert.equal(orcaCallCount(log), 1, 'repeated tool calls reuse the cached dispatch');
    assert.equal((await run({ hook_event_name: 'Stop', tokens: 225000 }, 'dispatched')).stdout, '', 'a warned worker repeats nothing on Stop');
    assert.equal(orcaCallCount(log), 1, 'Stop uses the same turn lookup');
    assert.match(ctx(await run({ hook_event_name: 'UserPromptSubmit', tokens: 225000 }, 'completed')), /^Context 225k tokens\. Write bank log/, 'a completed dispatch is ordinary on the next turn');
    assert.equal(orcaCallCount(log), 2, 'the next turn asks Orca again');
    for (let i = 0; i < 2; i++) assert.equal((await run({ hook_event_name: 'PostToolUse', tokens: 225000 }, 'completed')).stdout, '', `ordinary PostToolUse ${i + 1} stays silent`);
    assert.equal(orcaCallCount(log), 2, 'ordinary tool calls reuse the cached inactive dispatch');
    assert.match(ctx(await run({ hook_event_name: 'UserPromptSubmit', tokens: 225000 }, 'dispatched')), /past the worker limit/, 'a later dispatch on the same session turns it worker again');
    assert.equal(orcaCallCount(log), 3);
  } finally {
    cleanup(sid);
  }
});

test('context-check: a worker handoff file stays out of git add -A without modifying tracked files in a scratch repo', async () => {
  const bank = tmp(), repo = mkrepo('cc-handoff-ignore'), handle = `term_handoff_ignore_${process.pid}`;
  const tracked = 'keep.txt\n';
  writeFileSync(join(repo, '.gitignore'), tracked);
  g(repo, 'add', '.gitignore');
  g(repo, 'commit', '-q', '-m', 'base');
  const sid = `hignore-${process.pid}`;
  try {
    const r = await ccRun(bank, { hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: repo, tokens: 225000 }, {
      FAKE_ORCA_WORKERS: orcaWorkers([activeWorker(handle)]),
      ORCA_TERMINAL_HANDLE: handle,
    });
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /past the worker limit/);
    assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), tracked, 'tracked files are not edited');
    writeFileSync(join(repo, '.bank-handoff.md'), '# handoff\n');
    assert.equal(g(repo, 'status', '--porcelain'), '', 'git status is clean after writing the handoff');
    g(repo, 'add', '-A');
    assert.equal(g(repo, 'status', '--porcelain'), '', 'git add -A does not stage the handoff');
    assert.equal(g(repo, 'diff', '--cached', '--name-only'), '', 'nothing is staged by git add -A');
  } finally {
    cleanup(sid);
  }
});

test('context-check: an agy worker warns again after compaction drops its transcript below the limit', async () => {
  const bank = tmp(), repo = mkrepo('cc-agy-compact'), f = join(tmp(), 'agy-compact.jsonl'), log = join(tmp(), 'orca-agy-compact.log');
  const handle = `term_agy_comp_${process.pid}`, sid = `agycomp-${process.pid}`;
  const planner = (tok: number) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: tok - 1000 });
  const run = (tok: number) => {
    writeFileSync(f, planner(tok) + '\n');
    return ccRun(bank, { hook_event_name: 'PostToolUse', session_id: sid, cwd: repo, transcript_path: f }, {
      FAKE_ORCA_LOG: log,
      FAKE_ORCA_WORKERS: orcaWorkers([activeWorker(handle)]),
      ORCA_TERMINAL_HANDLE: handle,
    });
  };
  const ctx = (r: RunBankResult) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  try {
    assert.match(ctx(await run(225000)), /past the worker limit/);
    assert.equal((await run(60000)).stdout, '', 'after compaction the transcript is below the limit and silent');
    assert.match(ctx(await run(225000)), /past the worker limit/, 'warns again once it passes the limit after compaction');
  } finally {
    cleanup(sid);
  }
});
