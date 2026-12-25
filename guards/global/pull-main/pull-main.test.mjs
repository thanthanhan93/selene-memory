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

test('fires on every merge the line runs and passes on text that only mentions one', async () => {
  const fired = async command => (await decide(guard, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } })).fire;
  for (const c of [
    'cd repo\ngh pr merge 1', 'if gh pr checks 1; then gh pr merge 1; fi', 'A=1 GH_HOST=x gh-axi pr merge 1', 'timeout 60 gh pr merge 1',
    'out=$(gh pr merge 1 2>&1)', 'gh pr merge 1 | tail -3', 'bash -c "gh pr merge 1"', 'echo 1 | xargs gh pr merge', "bash <<'EOF'\ngh pr merge 1\nEOF",
    "echo 'unclosed\n; gh pr merge 1",
  ]) assert.equal(await fired(c), true, c);
  for (const c of [
    "git commit -m 'a; gh pr merge 1'", 'gh pr comment 1 --body "next; gh pr merge 1"', "cat <<'EOF'\nx; gh pr merge 1\nEOF", 'ls # ; gh pr merge 1', 'gh pr view 1; gh pr checks 1',
  ]) assert.equal(await fired(c), false, c);
});
