import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.mjs')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = rel => import(pathToFileURL(join(FW, rel)).href);
const { parse } = await load('bin/infra/frontmatter.mjs');
const { runFixtures, decide } = await load('bin/feature/guard/guard-check.mjs');

const fm = parse(readFileSync(join(HERE, 'GUARD.md'), 'utf8')).fm;
const guard = { id: 'host-load-block', scope: 'global', dir: HERE, fm };

test('fixtures pass', async () => {
  const r = await runFixtures({ id: 'host-load-block', scope: 'global', dir: HERE, fm: { event: 'before-tool', effect: 'block' } });
  assert.deepEqual(r, { pass: true, failed: [] });
});

test('blocks a command that runs a script file holding a busy loop, directly or through another script; allows a script without one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-load-block-'));
  const busyLoop = ['for', '(;;)', '{}'].join('');
  writeFileSync(join(dir, 'burn.mjs'), `${busyLoop}\n`);
  writeFileSync(join(dir, 'run-burn.sh'), 'node ./burn.mjs\n');
  writeFileSync(join(dir, 'ok.mjs'), 'console.log(1);\n');
  const ev = command => ({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command } });
  assert.equal((await decide(guard, ev('node ./burn.mjs'))).fire, true);
  assert.equal((await decide(guard, ev('sh ./run-burn.sh'))).fire, true);
  assert.equal((await decide(guard, ev('node ./ok.mjs'))).fire, false);
});
