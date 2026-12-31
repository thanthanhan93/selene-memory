import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmp, put, putGuard } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { checkData } from './check.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CHECK_URL = pathToFileURL(join(ROOT, 'bin', 'feature', 'bank', 'check.ts')).href;

const checkRun = (bank: string, env: Record<string, string> = {}) => runBank(['check'], {
  cwd: ROOT,
  env: { ...process.env, HOME: tmp('chk-home-'), MEMORY_BANK: bank, ...env },
});

function checkFixtures(root: string) {
  const script = `const { checkWithFixtures } = await import(${JSON.stringify(CHECK_URL)});\nprocess.exit(await checkWithFixtures({ root: process.env.TEST_ROOT }));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, MEMORY_BANK: tmp('chk-fixtures-bank-'), TEST_ROOT: root },
    encoding: 'utf8',
  });
}

const repoRoot = () => {
  const root = tmp('chk-repo-');
  put(root, 'prompts/group-protocol.md', 'Read ${BANK_REF}/knowledge.md and ${BANK_REF}/dispatch.md\n');
  put(root, 'prompts/protocol/knowledge.md', '# Knowledge\n');
  put(root, 'prompts/protocol/dispatch.md', [
    '## Roles',
    '| role | file |',
    '| --- | --- |',
    '| implementer | prompts/agents/implementer.md |',
    '## Presets',
    '| preset | implementer | lead |',
    '| --- | --- | --- |',
    '| cheap (default) | claude | claude |',
    '',
  ].join('\n'));
  put(root, 'prompts/agents/implementer.md', '# implementer\n');
  put(root, 'prompts/pstack/models.md', [
    '## Models',
    '| pstack role | claude | opencode | agy |',
    '| --- | --- | --- | --- |',
    '| feature | sonnet | m-o | m-a |',
    '| lead | role-lead | - | - |',
    '| implementer | role-implementer | - | - |',
    '| session hook | on | on | on |',
    '## Effort levels',
    '| cli | carry | levels |',
    '| --- | --- | --- |',
    '| claude | `@level` | low, high |',
    '| opencode | `#variant` | low, high |',
    '| agy | `-<level>` id suffix | low, high |',
    '',
  ].join('\n'));
  put(root, 'prompts/pstack/version', '1.0.0\n');
  return root;
};

test('check: a bad log heading order or markdown heading warns under Log format and exits 0; a well-formed log adds no warn', async () => {
  const bank = tmp('chk-log-');
  const log = 'work/p/log/2026-01-01-0100-a.md';
  put(bank, log, 'Open:\n- none\n\nDone:\n- x\n');
  let r = await checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\[Log format\] 1/);
  assert.match(r.stdout, /warn: work\/p\/log\/2026-01-01-0100-a\.md headings: need Done:, Open:/);
  put(bank, log, '## Done:\n- x\n\nOpen:\n- none\n');
  r = await checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\[Log format\] 1/);
  assert.match(r.stdout, /warn: work\/p\/log\/2026-01-01-0100-a\.md markdown heading:/);
  put(bank, log, 'Done:\n- x\n\nOpen:\n- none\n');
  r = await checkRun(bank);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /\[Log format\]/);
  assert.doesNotMatch(r.stdout, /warn: work\/p\/log\//);
});

test('check: a broken guard declaration is an error in checkData and checkWithFixtures exits 1', () => {
  const root = repoRoot();
  putGuard(root, 'global', 'bad', {
    fm: { effect: 'explode' },
    fixtures: {
      fire: { expect: 'fire', event: { tool_name: 'Bash' } },
      pass: { expect: 'pass', event: { tool_name: 'Edit' } },
    },
  });
  const d = checkData({ root });
  assert.ok(d.bad.includes("guards/global/bad: unknown effect 'explode'"), d.bad.join('\n'));
  const r = checkFixtures(root);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /guards\/global\/bad: unknown effect 'explode'/);
});

test('checkData: a match-key guard folder with only check.mjs is an error naming check.mjs', () => {
  const root = repoRoot();
  putGuard(root, 'global', 'legacy', { fm: { fact: 'push command', 'match-command': '^git push' } });
  put(root, 'guards/global/legacy/check.mjs', 'export default () => true;\n');
  const d = checkData({ root });
  assert.deepEqual(d.bad, ['guards/global/legacy: check.mjs is not supported; migrate it to check.ts']);
});

test('checkWithFixtures: a guard whose fixture fails reports fixtures failed and exits 1', () => {
  const root = repoRoot();
  putGuard(root, 'global', 'fx', {
    fm: { 'match-command': '^git push' },
    fixtures: {
      fire: { expect: 'fire', event: { tool_name: 'Bash', tool_input: { command: 'git push' } } },
      pass: { expect: 'pass', event: { tool_name: 'Bash', tool_input: { command: 'ls' } } },
      wrong: { expect: 'fire', event: { tool_name: 'Bash', tool_input: { command: 'ls' } } },
    },
  });
  const r = checkFixtures(root);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /guards\/global\/fx: fixtures failed: wrong/);
});

test('checkWithFixtures: a well-formed guard with a fire and a pass fixture passes and exits 0', () => {
  const root = repoRoot();
  putGuard(root, 'global', 'ok', {
    fm: { fact: 'push command', 'match-command': '^git push' },
    fixtures: {
      fire: { expect: 'fire', event: { tool_name: 'Bash', tool_input: { command: 'git push' } } },
      pass: { expect: 'pass', event: { tool_name: 'Bash', tool_input: { command: 'ls' } } },
    },
  });
  const d = checkData({ root });
  assert.deepEqual(d.bad, []);
  assert.deepEqual(d.warn, []);
  const r = checkFixtures(root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^bank check: ok\n/);
});

test('check: bank check on a clean temp bank with the real repo guards is ok and exits 0', async () => {
  const r = await checkRun(tmp('chk-clean-guards-'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^bank check: ok\n/);
  assert.doesNotMatch(r.stdout, /guards\//);
});
