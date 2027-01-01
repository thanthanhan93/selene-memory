import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { TEST_ORCA_TIMEOUT_MS } from '../../testkit/env.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CRON_PROMPT = join(ROOT, 'prompts', 'learn', 'cron.md');

function setupEnv({
  bots = [{ id: 'bot-1', name: 'demo-bot' }],
  automations = [],
  withOrca = true,
  botFolders = [{ folder: 'demo-bot', json: { id: 'bot-1', name: 'demo-bot' } }],
  orcaDelayMs = 0,
}: { bots?: any[]; automations?: any[]; withOrca?: boolean; botFolders?: Array<{ folder: string; json: any }>; orcaDelayMs?: number } = {}) {
  const home = tmp('sched-home-');
  const bank = tmp('sched-bank-');
  const binDir = tmp('sched-bin-');
  const stateFile = join(tmp('sched-state-'), 'orca-state.json');
  const logFile = join(tmp('sched-log-'), 'orca-log.jsonl');

  for (const { folder, json } of botFolders) {
    const dir = join(home, '.orca', 'bots', folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'bot.json'), JSON.stringify(json, null, 2));
  }

  writeFileSync(stateFile, JSON.stringify({ bots, automations, nextId: 1 }, null, 2));
  writeFileSync(logFile, '');

  if (withOrca) {
    const stub = join(binDir, 'orca');
    writeFileSync(stub, `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = process.env.STUB_ORCA_STATE;
const logFile = process.env.STUB_ORCA_LOG;
const args = process.argv.slice(2);
const delayMs = ${Math.max(0, Number(orcaDelayMs) || 0)};
if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const hasJson = args.includes('--json');
const clean = args.filter(a => a !== '--json');
const out = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
const flagVal = (name) => {
  const i = clean.indexOf(name);
  return i >= 0 && i + 1 < clean.length ? clean[i + 1] : undefined;
};

if (clean[0] === 'bot' && clean[1] === 'list') {
  out({ ok: true, result: { bots: state.bots } });
  process.exit(0);
}
if (clean[0] === 'automations' && clean[1] === 'list') {
  out({ ok: true, result: { automations: state.automations } });
  process.exit(0);
}
if (clean[0] === 'automations' && clean[1] === 'create') {
  const id = 'auto-' + state.nextId++;
  const botName = flagVal('--bot');
  const bot = state.bots.find(b => !b.server && (b.name === botName || b.id === botName));
  const auto = {
    id,
    name: flagVal('--name') || '',
    bot: { botId: bot?.id ?? '', name: bot?.name ?? botName },
    prompt: flagVal('--prompt') || '',
    rrule: 'FREQ=DAILY',
    time: flagVal('--time') || '',
    timezone: flagVal('--timezone') || '',
    runsIn: flagVal('--runs-in') || '',
    resultsTo: flagVal('--results-to') || '',
    precheck: flagVal('--precheck') || '',
    agent: flagVal('--agent') || '',
    model: flagVal('--model') || '',
    enabled: true,
  };
  state.automations.push(auto);
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  out({ ok: true, result: { automation: auto } });
  process.exit(0);
}
if (clean[0] === 'automations' && clean[1] === 'edit') {
  const id = clean[2];
  const auto = state.automations.find(a => a.id === id);
  if (!auto) {
    out({ ok: false, error: { message: 'automation not found: ' + id } });
    process.exit(1);
  }
  const set = (flag, key) => {
    const v = flagVal(flag);
    if (v !== undefined) auto[key] = v;
  };
  set('--name', 'name');
  set('--prompt', 'prompt');
  set('--time', 'time');
  const tz = flagVal('--timezone');
  auto.timezone = tz !== undefined ? tz : 'UTC';
  set('--runs-in', 'runsIn');
  set('--results-to', 'resultsTo');
  set('--precheck', 'precheck');
  set('--agent', 'agent');
  set('--model', 'model');
  if (clean.includes('--enabled')) auto.enabled = true;
  if (clean.includes('--disabled')) auto.enabled = false;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  out({ ok: true, result: { automation: auto } });
  process.exit(0);
}
if (clean[0] === 'automations' && clean[1] === 'remove') {
  const id = clean[2];
  const idx = state.automations.findIndex(a => a.id === id);
  if (idx < 0) {
    out({ ok: false, error: { message: 'automation not found: ' + id } });
    process.exit(1);
  }
  state.automations.splice(idx, 1);
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  out({ ok: true, result: { removed: id } });
  process.exit(0);
}
process.stderr.write('unexpected stub orca args (json=' + hasJson + '): ' + args.join(' ') + '\\n');
process.exit(1);
`);
    chmodSync(stub, 0o755);
  }

  const basePath = withOrca ? `${binDir}:${process.env.PATH || ''}` : '/nonexistent';
  const env = {
    HOME: home,
    MEMORY_BANK: bank,
    PATH: basePath,
    STUB_ORCA_STATE: stateFile,
    STUB_ORCA_LOG: logFile,
    BANK_ORCA_TIMEOUT_MS: TEST_ORCA_TIMEOUT_MS,
  };
  const groupStateFile = join(home, '.config', 'luna-bank', 'group-schedules.json');
  const readOrcaState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const readOrcaLog = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const resetOrcaLog = () => writeFileSync(logFile, '');
  const readGroupState = () => JSON.parse(readFileSync(groupStateFile, 'utf8'));
  const run = (args: string[]) => runBank(['group', 'schedule', ...args], { cwd: ROOT, env });

  return { home, bank, env, groupStateFile, readOrcaState, readOrcaLog, resetOrcaLog, readGroupState, run };
}

test('create when none exists, then second run edits the same id', async () => {
  const s = setupEnv();
  const r1 = await s.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /schedule: created auto-1 for demo-bot \(07:30 Europe\/Berlin\)/);

  const st1 = s.readOrcaState();
  assert.equal(st1.automations.length, 1);
  assert.equal(st1.automations[0].id, 'auto-1');
  assert.equal(st1.automations[0].name, 'Morning learn (group memory)');
  assert.equal(st1.automations[0].time, '07:30');
  assert.equal(st1.automations[0].timezone, 'Europe/Berlin');
  assert.equal(st1.automations[0].runsIn, 'new');
  assert.equal(st1.automations[0].resultsTo, 'chat');
  assert.match(st1.automations[0].prompt, /prompts\/learn\/cron\.md/);
  assert.match(st1.automations[0].precheck, /test ! -e "\$HOME\/\.orca\/bots\/demo-bot\/memory\/hoc-moi-sang\/\$\(date \+%F\)\.verified\.json"/);

  const gs1 = s.readGroupState();
  assert.equal(gs1.version, 1);
  assert.deepEqual(gs1.schedules['bot-1'], { id: 'auto-1', bot: 'demo-bot', botId: 'bot-1' });

  const r2 = await s.run(['--bot', 'demo-bot', '--time', '08:15']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /schedule: updated auto-1 for demo-bot \(08:15\)/);

  const st2 = s.readOrcaState();
  assert.equal(st2.automations.length, 1);
  assert.equal(st2.automations[0].id, 'auto-1');
  assert.equal(st2.automations[0].time, '08:15');
});

test('adopts existing matching scheduled automation and ignores event-only automation', async () => {
  const s = setupEnv({
    automations: [
      {
        id: 'event-only-1',
        name: 'Event hook',
        bot: { botId: 'bot-1', name: 'demo-bot' },
        prompt: 'Run bank group learn on event',
        rrule: null,
        enabled: true,
      },
      {
        id: 'legacy-1',
        name: 'Custom Morning Run',
        bot: { botId: 'bot-1', name: 'demo-bot' },
        prompt: 'Read ~/.config/luna-bank/framework/prompts/learn/cron.md',
        rrule: 'FREQ=DAILY',
        timezone: 'UTC',
        enabled: false,
      },
    ],
  });

  const r = await s.run(['--bot', 'demo-bot', '--time', '09:00']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /schedule: updated legacy-1 for demo-bot \(09:00\)/);

  const st = s.readOrcaState();
  assert.equal(st.automations.length, 2);
  assert.equal(st.automations[1].id, 'legacy-1');
  assert.equal(st.automations[1].name, 'Custom Morning Run');
  assert.equal(st.automations[1].enabled, false);
  assert.equal(st.automations[1].timezone, 'UTC');

  const gs = s.readGroupState();
  assert.deepEqual(gs.schedules['bot-1'], { id: 'legacy-1', bot: 'demo-bot', botId: 'bot-1' });
});

test('edit preserves display name, enabled state, timezone, and omits --model when not provided', async () => {
  const s = setupEnv({
    automations: [
      {
        id: 'auto-keep',
        name: 'Owner Renamed It',
        bot: { botId: 'bot-1', name: 'demo-bot' },
        prompt: 'bank group learn',
        rrule: 'FREQ=DAILY',
        timezone: 'America/New_York',
        enabled: false,
      },
    ],
  });

  const r = await s.run(['--bot', 'demo-bot', '--time', '07:45']);
  assert.equal(r.status, 0, r.stderr);

  const editCall = s.readOrcaLog().find(args => args[0] === 'automations' && args[1] === 'edit');
  assert.ok(editCall, 'expected automations edit call');
  assert.equal(editCall.includes('--name'), false);
  assert.equal(editCall.includes('--enabled'), false);
  assert.equal(editCall.includes('--disabled'), false);
  assert.equal(editCall.includes('--model'), false);
  assert.equal(editCall.includes('--agent'), false);
  const tzIdx = editCall.indexOf('--timezone');
  assert.ok(tzIdx >= 0, 'expected --timezone on edit');
  assert.equal(editCall[tzIdx + 1], 'America/New_York');

  const updated = s.readOrcaState().automations[0];
  assert.equal(updated.name, 'Owner Renamed It');
  assert.equal(updated.enabled, false);
  assert.equal(updated.timezone, 'America/New_York');
});

test('--dry prints plan without writing to Orca or state file for create, edit, and remove', async () => {
  const s = setupEnv();
  const rCreate = await s.run(['--bot', 'demo-bot', '--time', '07:30', '--dry']);
  assert.equal(rCreate.status, 0, rCreate.stderr);
  assert.match(rCreate.stdout, /dry-run: would create schedule for demo-bot at 07:30 \(Europe\/Berlin\)/);
  assert.equal(existsSync(s.groupStateFile), false);
  assert.equal(s.readOrcaState().automations.length, 0);
  assert.equal(s.readOrcaLog().some(a => ['create', 'edit', 'remove'].includes(a[1])), false);

  const s2 = setupEnv({
    automations: [
      {
        id: 'existing-1',
        name: 'Morning',
        bot: { botId: 'bot-1', name: 'demo-bot' },
        prompt: 'bank group learn',
        rrule: 'FREQ=DAILY',
        timezone: 'Europe/Berlin',
        enabled: true,
      },
    ],
  });
  const rEdit = await s2.run(['--bot', 'demo-bot', '--time', '08:00', '--dry']);
  assert.equal(rEdit.status, 0, rEdit.stderr);
  assert.match(rEdit.stdout, /dry-run: would edit schedule existing-1 for demo-bot at 08:00 \(adopted\)/);
  assert.equal(existsSync(s2.groupStateFile), false);
  assert.equal(s2.readOrcaLog().some(a => ['create', 'edit', 'remove'].includes(a[1])), false);

  s2.resetOrcaLog();
  const rRemove = await s2.run(['--bot', 'demo-bot', '--remove', '--dry']);
  assert.equal(rRemove.status, 0, rRemove.stderr);
  assert.match(rRemove.stdout, /dry-run: would remove schedule existing-1 for demo-bot/);
  assert.equal(s2.readOrcaState().automations.length, 1);
  assert.equal(s2.readOrcaLog().some(a => ['create', 'edit', 'remove'].includes(a[1])), false);
});

test('--remove removes only this schedule, clears state entry, and second remove is a no-op', async () => {
  const s = setupEnv({
    automations: [
      {
        id: 'other-1',
        name: 'Other Automation',
        bot: { botId: 'bot-1', name: 'demo-bot' },
        prompt: 'do something unrelated',
        rrule: 'FREQ=DAILY',
        enabled: true,
      },
    ],
  });
  assert.equal((await s.run(['--bot', 'demo-bot', '--time', '07:30'])).status, 0);
  assert.equal(s.readOrcaState().automations.length, 2);

  const r1 = await s.run(['--bot', 'demo-bot', '--remove']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /schedule: removed auto-1 for demo-bot/);
  assert.deepEqual(s.readOrcaState().automations.map((a: { id: string }) => a.id), ['other-1']);
  assert.deepEqual(s.readGroupState().schedules, {});

  const r2 = await s.run(['--bot', 'demo-bot', '--remove']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /schedule: no morning learn schedule found for demo-bot/);
});

test('error cases exit 2 and change nothing', async () => {
  const missingOrca = setupEnv({ withOrca: false });
  const rMissing = await missingOrca.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(rMissing.status, 2);
  assert.match(rMissing.stderr, /orca CLI not found on PATH/);
  assert.equal(existsSync(missingOrca.groupStateFile), false);

  const s = setupEnv();
  const rUnknown = await s.run(['--bot', 'no-such-bot', '--time', '07:30']);
  assert.equal(rUnknown.status, 2);
  assert.match(rUnknown.stderr, /unknown bot/i);

  for (const badArgs of [
    ['--bot', 'demo-bot', '--time', '24:00'],
    ['--bot', 'demo-bot', '--time', '6:5'],
    ['--bot', 'demo-bot', '--time', 'abc'],
    ['--bot', 'demo-bot'],
  ]) {
    const r = await s.run(badArgs);
    assert.equal(r.status, 2, badArgs.join(' '));
  }
  assert.equal(s.readOrcaState().automations.length, 0);
  assert.equal(existsSync(s.groupStateFile), false);

  const dup = setupEnv({
    automations: [
      { id: 'dup-1', name: 'M1', bot: { botId: 'bot-1', name: 'demo-bot' }, prompt: 'prompts/learn/cron.md', rrule: 'FREQ=DAILY' },
      { id: 'dup-2', name: 'M2', bot: { botId: 'bot-1', name: 'demo-bot' }, prompt: 'bank group learn', rrule: 'FREQ=DAILY' },
    ],
  });
  const rDup = await dup.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(rDup.status, 2);
  assert.match(rDup.stderr, /dup-1/);
  assert.match(rDup.stderr, /dup-2/);
  assert.equal(existsSync(dup.groupStateFile), false);
});

test('resolves report folder from bot.json id and fails when missing', async () => {
  const s = setupEnv({
    bots: [{ id: 'bot-1', name: 'demo-bot' }],
    botFolders: [{ folder: 'custom-folder', json: { id: 'bot-1', name: 'demo-bot' } }],
  });
  const r = await s.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    s.readOrcaState().automations[0].precheck,
    /test ! -e "\$HOME\/\.orca\/bots\/custom-folder\/memory\/hoc-moi-sang\/\$\(date \+%F\)\.verified\.json"/,
  );

  const missing = setupEnv({
    bots: [{ id: 'bot-1', name: 'demo-bot' }],
    botFolders: [],
  });
  const rMissing = await missing.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(rMissing.status, 2);
  assert.match(rMissing.stderr, /demo-bot/);
  assert.match(rMissing.stderr, /--report-dir/);
  assert.equal(missing.readOrcaState().automations.length, 0);
  assert.equal(existsSync(missing.groupStateFile), false);
});

test('ignores paired-server bots and rejects ambiguous local bot names', async () => {
  const remote = setupEnv({
    bots: [
      { id: 'remote-bot', name: 'demo-bot', server: 'remote-1' },
      { id: 'bot-1', name: 'demo-bot' },
    ],
  });
  const rRemote = await remote.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(rRemote.status, 0, rRemote.stderr);
  assert.equal(remote.readOrcaState().automations[0].bot.botId, 'bot-1');
  assert.deepEqual(remote.readGroupState().schedules['bot-1'], { id: 'auto-1', bot: 'demo-bot', botId: 'bot-1' });

  const ambig = setupEnv({
    bots: [
      { id: 'bot-a', name: 'demo-bot' },
      { id: 'bot-b', name: 'demo-bot' },
    ],
  });
  const rAmbig = await ambig.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(rAmbig.status, 2);
  assert.match(rAmbig.stderr, /bot-a/);
  assert.match(rAmbig.stderr, /bot-b/);
  assert.equal(ambig.readOrcaState().automations.length, 0);
  assert.equal(existsSync(ambig.groupStateFile), false);
});

test('fails loudly when group-schedules.json is invalid JSON', async () => {
  const s = setupEnv();
  mkdirSync(join(s.home, '.config', 'luna-bank'), { recursive: true });
  writeFileSync(s.groupStateFile, '{not json');
  const r = await s.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(s.groupStateFile), `expected stderr to include ${s.groupStateFile}, got: ${r.stderr}`);
  assert.equal(readFileSync(s.groupStateFile, 'utf8'), '{not json');
  assert.equal(s.readOrcaState().automations.length, 0);
});

test('a slow orca past BANK_ORCA_TIMEOUT_MS exits 2 with ETIMEDOUT and changes no state', async () => {
  const s = setupEnv({ orcaDelayMs: 300 });
  s.env.BANK_ORCA_TIMEOUT_MS = '100';
  const r = await s.run(['--bot', 'demo-bot', '--time', '07:30']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /ETIMEDOUT/);
  assert.equal(existsSync(s.groupStateFile), false);
  assert.equal(s.readOrcaState().automations.length, 0);
});

test('prompts/learn/cron.md writes the report before the verified marker and sums counts across groups', () => {
  assert.equal(existsSync(CRON_PROMPT), true);
  const text = readFileSync(CRON_PROMPT, 'utf8');
  const reportWriteIdx = text.indexOf('atomically write the captured stdout and stderr to <report folder>/<YYYY-MM-DD>.md');
  const verifiedWriteIdx = text.indexOf('atomically write <report folder>/<YYYY-MM-DD>.verified.json');
  assert.ok(reportWriteIdx >= 0, 'expected atomic report write step');
  assert.ok(verifiedWriteIdx > reportWriteIdx, 'expected report write before verified marker write');
  assert.match(text, /Sum the `Facts` and `unclear` counts across all groups/);
});

test('rejects --report-dir inside the synced bank with exit 2', async () => {
  const s = setupEnv();
  const inside = join(s.bank, 'reports');
  const rInside = await s.run(['--bot', 'demo-bot', '--time', '07:30', '--report-dir', inside]);
  assert.equal(rInside.status, 2);
  assert.match(rInside.stderr, /outside the bank/i);

  const rRoot = await s.run(['--bot', 'demo-bot', '--time', '07:30', '--report-dir', s.bank]);
  assert.equal(rRoot.status, 2);
  assert.match(rRoot.stderr, /outside the bank/i);

  assert.equal(s.readOrcaState().automations.length, 0);
  assert.equal(existsSync(s.groupStateFile), false);
});
