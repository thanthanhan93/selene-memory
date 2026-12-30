import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.ts';
import { botRoleFromCwd, isOrcaDispatched } from './role-map.ts';

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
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

test('botRoleFromCwd: recognises a bot under ORCA_USER_DATA_PATH/bots', () => {
  const data = tmp('role-map-data-');
  const bot = join(data, 'bots', 'demo');
  mkdirSync(bot, { recursive: true });
  writeFileSync(join(bot, 'bank-bot.json'), '{}');
  withEnv({ ORCA_USER_DATA_PATH: data, BANK_ORCA_BOTS_DIR: undefined }, () => {
    assert.equal(botRoleFromCwd(bot, tmp('role-map-home-')), 'bot');
  });
});

test('botRoleFromCwd: keeps the Mac ~/.orca/bots layout', () => {
  const home = tmp('role-map-home-');
  const bot = join(home, '.orca', 'bots', 'demo');
  mkdirSync(bot, { recursive: true });
  writeFileSync(join(bot, 'bank-bot.json'), '{}');
  withEnv({ ORCA_USER_DATA_PATH: undefined, BANK_ORCA_BOTS_DIR: undefined }, () => {
    assert.equal(botRoleFromCwd(bot, home), 'bot');
  });
  withEnv({ ORCA_USER_DATA_PATH: tmp('role-map-data-'), BANK_ORCA_BOTS_DIR: undefined }, () => {
    assert.equal(botRoleFromCwd(bot, home), 'bot');
  });
});

test('botRoleFromCwd: recognises bank-bot.json and bot.json bots and returns null for neither', () => {
  const home = tmp('role-map-home-');
  const bankBot = join(home, '.orca', 'bots', 'demo');
  const orcaBot = join(home, '.orca', 'bots', 'plain');
  const empty = join(home, '.orca', 'bots', 'empty');
  for (const d of [bankBot, orcaBot, empty]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bankBot, 'bank-bot.json'), '{}');
  writeFileSync(join(orcaBot, 'bot.json'), '{}');
  withEnv({ ORCA_USER_DATA_PATH: undefined, BANK_ORCA_BOTS_DIR: undefined }, () => {
    assert.equal(botRoleFromCwd(bankBot, home), 'bot');
    assert.equal(botRoleFromCwd(orcaBot, home), 'bot');
    assert.equal(botRoleFromCwd(empty, home), null);
  });
});

test('botRoleFromCwd: returns null for a folder outside both bot roots', () => {
  const data = tmp('role-map-data-');
  mkdirSync(join(data, 'bots'), { recursive: true });
  withEnv({ ORCA_USER_DATA_PATH: data, BANK_ORCA_BOTS_DIR: undefined }, () => {
    assert.equal(botRoleFromCwd(tmp('role-map-other-'), tmp('role-map-home-')), null);
  });
});

test('isOrcaDispatched: follows nextCursor pages so a worker on a later page is found, and a repeating cursor stops', () => {
  const bin = tmp('role-map-orca-');
  const log = join(bin, 'orca.log');
  writeFileSync(join(bin, 'orca'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_ORCA_LOG"
case "$*" in
  *"--cursor second-page"*) printf '%s\\n' "$FAKE_ORCA_PAGE2" ;;
  *) printf '%s\\n' "$FAKE_ORCA_PAGE1" ;;
esac
`, { mode: 0o755 });
  const page1 = JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'completed', agentTerminalHandle: 'term_old' }], nextCursor: 'second-page' } });
  const page2 = JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'dispatched', agentTerminalHandle: 'term_late' }], nextCursor: null } });
  withEnv({
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_ORCA_LOG: log,
    FAKE_ORCA_PAGE1: page1,
    FAKE_ORCA_PAGE2: page2,
  }, () => {
    assert.equal(isOrcaDispatched({ handle: 'term_late' }), true, 'worker on the second page is found');
    assert.equal(isOrcaDispatched({ handle: 'term_old' }), false, 'completed worker on the first page is not active');
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 4);
    assert.ok(calls.some(c => c.includes('--cursor second-page')), 'passed the cursor unchanged');
  });
  const loopLog = join(bin, 'orca-loop.log');
  writeFileSync(join(bin, 'orca'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_ORCA_LOG"
printf '%s\\n' "$FAKE_ORCA_PAGE1"
`, { mode: 0o755 });
  const loopPage = JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'completed', agentTerminalHandle: 'term_loop' }], nextCursor: 'same-cursor' } });
  withEnv({
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_ORCA_LOG: loopLog,
    FAKE_ORCA_PAGE1: loopPage,
  }, () => {
    assert.equal(isOrcaDispatched({ handle: 'term_loop' }), false, 'repeating cursor terminates without a match');
    assert.equal(readFileSync(loopLog, 'utf8').trim().split('\n').filter(Boolean).length, 2, 'asks the repeated cursor once then stops');
  });
});
