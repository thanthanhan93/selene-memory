import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.mjs')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = rel => import(pathToFileURL(join(FW, rel)).href);
const { parse } = await load('bin/infra/frontmatter.mjs');
const { runFixtures, decide } = await load('bin/feature/guard/guard-check.mjs');

const { fm, body } = parse(readFileSync(join(HERE, 'GUARD.md'), 'utf8'));
const guard = { id: 'pull-main', scope: 'global', dir: HERE, fm };

test('a merge injects context after the tool telling the agent to pull main in the main checkout, never blocks', () => {
  assert.equal(fm.event, 'after-tool');
  assert.equal(fm.effect, 'inject');
  assert.match(body, /Pull main in the main checkout/);
  assert.match(body, /git pull --ff-only/);
});

test('fixtures pass', async () => {
  const r = await runFixtures(guard);
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('fires on chained gh/gh-axi pr merge and passes on non-merge bash commands', async () => {
  const ev = command => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } });
  assert.equal((await decide(guard, ev('git status && gh pr merge 12 --squash'))).fire, true);
  assert.equal((await decide(guard, ev('gh-axi pr merge 12'))).fire, true);
  assert.equal((await decide(guard, ev('gh pr view 12'))).fire, false);
});
