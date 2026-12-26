import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.ts')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = (rel: string) => import(pathToFileURL(join(FW, rel)).href);
const { parse } = await load('bin/infra/frontmatter.ts');
const { runFixtures, decide } = await load('bin/feature/guard/guard-check.ts');

const { fm } = parse(readFileSync(join(HERE, 'GUARD.md'), 'utf8'));
const guard = { id: 'pull-main', scope: 'global', dir: HERE, fm };

test('pull-main guard declares after-tool event and inject effect', () => {
  assert.equal(fm.event, 'after-tool');
  assert.equal(fm.effect, 'inject');
});

test('fixtures pass', async () => {
  const r = await runFixtures(guard);
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('fires on chained gh/gh-axi pr merge and passes on non-merge bash commands', async () => {
  const ev = (command: string) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } });
  assert.equal((await decide(guard, ev('git status && gh pr merge 12 --squash'))).fire, true);
  assert.equal((await decide(guard, ev('gh-axi pr merge 12'))).fire, true);
  assert.equal((await decide(guard, ev('gh pr view 12'))).fire, false);
});

test('fires on every merge the line runs and passes on text that only mentions one', async () => {
  const fired = async (command: string) => (await decide(guard, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } })).fire;
  for (const c of [
    'cd repo\ngh pr merge 1', 'if gh pr checks 1; then gh pr merge 1; fi', 'A=1 GH_HOST=x gh-axi pr merge 1', 'timeout 60 gh pr merge 1',
    'out=$(gh pr merge 1 2>&1)', 'gh pr merge 1 | tail -3', "echo 'unclosed\n; gh pr merge 1",
  ]) assert.equal(await fired(c), true, c);
  for (const c of [
    "git commit -m 'a; gh pr merge 1'", 'gh pr comment 1 --body "next; gh pr merge 1"', "cat <<'EOF'\nx; gh pr merge 1\nEOF", 'ls # ; gh pr merge 1', 'gh pr view 1; gh pr checks 1',
  ]) assert.equal(await fired(c), false, c);
});
