import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import { HOME } from '../infra/roots.mjs';
import { BOT_CONFIG_FILE, BOT_SOUL_GENERATED_LINE, discoverManagedBots, orcaBotsDir, readBotConfig, renderBotSoul } from './bot.mjs';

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

/** @param {string} root @param {string} slug @param {string} [body] */
function ensureDir(root, slug, body) {
  const dir = join(root, slug);
  mkdirSync(dir, { recursive: true });
  if (body !== undefined) writeFileSync(join(dir, BOT_CONFIG_FILE), body);
  return dir;
}

test('readBotConfig: trims values, defaults name to the folder and preset to null, returns null without config', () => {
  const root = tmp();
  assert.equal(readBotConfig(ensureDir(root, 'empty')), null);
  assert.deepEqual(readBotConfig(ensureDir(root, 'multi', JSON.stringify({
    name: ' Multi Bot ',
    repos: [' /repos/a ', '/repos/b'],
    preset: ' cheap ',
  }))), {
    slug: 'multi',
    name: 'Multi Bot',
    repos: ['/repos/a', '/repos/b'],
    preset: 'cheap',
  });
  assert.deepEqual(readBotConfig(ensureDir(root, 'solo', JSON.stringify({ repos: ['/repos/one'] }))), {
    slug: 'solo',
    name: 'solo',
    repos: ['/repos/one'],
    preset: null,
  });
  assert.deepEqual(readBotConfig(ensureDir(root, 'blank-preset', JSON.stringify({ repos: ['/repos/one'], preset: '  ' }))), {
    slug: 'blank-preset',
    name: 'blank-preset',
    repos: ['/repos/one'],
    preset: null,
  });
});

test('readBotConfig: throws on invalid JSON, non-object, and invalid name, preset or repos', () => {
  const root = tmp();
  /** @type {Array<[string, string, RegExp]>} */
  const cases = [
    ['bad-json', '{not json', /invalid bank-bot\.json/],
    ['array', '[]', /expected a JSON object/],
    ['no-repos', JSON.stringify({ name: 'X' }), /repos must be a non-empty array/],
    ['empty-repos', JSON.stringify({ name: 'X', repos: [] }), /repos must be a non-empty array/],
    ['blank-repo', JSON.stringify({ name: 'X', repos: ['  '] }), /repos must be a non-empty array/],
    ['bad-name', JSON.stringify({ name: 123, repos: ['/repos/a'] }), /name must be a string/],
    ['bad-preset', JSON.stringify({ preset: true, repos: ['/repos/a'] }), /preset must be a string/],
  ];
  for (const [slug, body, re] of cases) {
    assert.throws(() => readBotConfig(ensureDir(root, slug, body)), re, slug);
  }
});

test('discoverManagedBots: returns valid bots, marks invalid configs, and skips unmanaged folders and files', () => {
  const root = tmp();
  ensureDir(root, 'valid', JSON.stringify({ name: 'Valid Bot', repos: ['/repos/a'], preset: 'cheap' }));
  ensureDir(root, 'solo', JSON.stringify({ repos: ['/repos/b'] }));
  ensureDir(root, 'broken', '{bad');
  ensureDir(root, 'plain');
  writeFileSync(join(root, 'stray.txt'), 'ignore\n');
  const found = discoverManagedBots(root);
  assert.deepEqual(found.map(b => [b.slug, b.kind]), [
    ['broken', 'invalid'],
    ['solo', 'template'],
    ['valid', 'template'],
  ]);
  const valid = found.find(b => b.slug === 'valid');
  assert.ok(valid?.kind === 'template');
  assert.deepEqual(valid.config, { slug: 'valid', name: 'Valid Bot', repos: ['/repos/a'], preset: 'cheap' });
  const broken = found.find(b => b.slug === 'broken');
  assert.ok(broken?.kind === 'invalid');
  assert.match(broken.error, /invalid bank-bot\.json/);
  assert.equal(broken.configPath, join(root, 'broken', BOT_CONFIG_FILE));
  assert.deepEqual(discoverManagedBots(join(root, 'missing')), []);
});

test('orcaBotsDir: paths.orca_bots_dir wins over ORCA_USER_DATA_PATH/bots', () => {
  const configured = tmp('bots-configured-');
  const data = tmp('orca-data-');
  mkdirSync(join(data, 'bots'), { recursive: true });
  withEnv({ BANK_ORCA_BOTS_DIR: configured, ORCA_USER_DATA_PATH: data }, () => {
    assert.equal(orcaBotsDir(), configured);
  });
});

test('orcaBotsDir: uses ORCA_USER_DATA_PATH/bots when the variable is set and the folder exists', () => {
  const data = tmp('orca-data-');
  const bots = join(data, 'bots');
  mkdirSync(bots, { recursive: true });
  withEnv({ BANK_ORCA_BOTS_DIR: undefined, ORCA_USER_DATA_PATH: data }, () => {
    assert.equal(orcaBotsDir(), bots);
  });
});

test('orcaBotsDir: uses ~/.orca/bots when ORCA_USER_DATA_PATH is unset', () => {
  withEnv({ BANK_ORCA_BOTS_DIR: undefined, ORCA_USER_DATA_PATH: undefined }, () => {
    assert.equal(orcaBotsDir(), join(HOME, '.orca', 'bots'));
  });
});

test('orcaBotsDir: keeps ~/.orca/bots when ORCA_USER_DATA_PATH is set but has no bots folder', () => {
  const data = tmp('orca-data-');
  mkdirSync(join(HOME, '.orca', 'bots'), { recursive: true });
  withEnv({ BANK_ORCA_BOTS_DIR: undefined, ORCA_USER_DATA_PATH: data }, () => {
    assert.equal(orcaBotsDir(), join(HOME, '.orca', 'bots'));
  });
});

test('renderBotSoul: includes generated line naming sources, and legacy option omits it', () => {
  const current = renderBotSoul({ name: 'Demo', repos: ['/repos/one'], preset: 'cheap' });
  const legacy = renderBotSoul({ name: 'Demo', repos: ['/repos/one'], preset: 'cheap' }, { legacy: true });
  assert.match(BOT_SOUL_GENERATED_LINE, /bank setup/);
  assert.match(BOT_SOUL_GENERATED_LINE, /prompts\/bots\/bot\.md/);
  assert.match(BOT_SOUL_GENERATED_LINE, /bank-bot\.json/);
  assert.ok(current.includes(BOT_SOUL_GENERATED_LINE));
  assert.ok(!legacy.includes(BOT_SOUL_GENERATED_LINE));
  assert.equal(current, `${BOT_SOUL_GENERATED_LINE}\n\n${legacy}`);
});
