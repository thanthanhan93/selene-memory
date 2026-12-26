import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import { botRoleFromCwd } from './role-map.mjs';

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
