import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('blocks a script or text that burns only when the command runs it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'host-load-block-')), dir = join(root, 'd');
  mkdirSync(dir);
  const loop = ['for', '(;;)', '{}'].join(''), pyLoop = ['while True', ' pass'].join(':'), shLoop = ['while true', 'do :', 'done'].join('; ');
  writeFileSync(join(dir, 'burn.mjs'), `${loop}\n`);
  writeFileSync(join(dir, 'burn.py'), `import os\n${pyLoop.replace(': ', ':\n    ')}\n`);
  writeFileSync(join(dir, 'burn.sh'), `${shLoop}\n`);
  writeFileSync(join(dir, 'ok.mjs'), 'console.log(1);\n');
  const fired = async (command, cwd = dir) => (await decide(guard, { hook_event_name: 'PreToolUse', session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command } })).fire;
  for (const c of [
    'node burn.mjs', 'python3 burn.py', 'python3 -u ./burn.py', 'bash burn.sh', '. burn.sh', './burn.sh', 'node --test ok.mjs burn.mjs', 'node -r ./ok.mjs burn.mjs',
    'timeout 5 node burn.mjs', 'nohup nice -n 5 node burn.mjs &', 'A=1 node burn.mjs', 'ls\nnode burn.mjs', '(node burn.mjs)', 'for i in 1 2; do node burn.mjs & done', 'node < burn.mjs',
    'bash -c "node burn.mjs"', 'node burn.mjs | tee log', 'cat ./burn.mjs | node', 'cp ./burn.mjs ./b.mjs && node ./b.mjs', 'cat ./burn.mjs > b.mjs; node b.mjs', 'f=./burn.mjs; node $f',
    'for f in ./burn.mjs; do node $f; done', 'ls ./burn.mjs | xargs node', 'some-runner ./burn.mjs',
    `node -e "${loop}"`, `python3 -c "${pyLoop}"`, `node <<'EOF'\n${loop}\nEOF`, `bash -c '${shLoop}'`, `echo "${loop}" | node`, `echo "${loop}" > b.mjs && node b.mjs`,
    `echo "a" && ${shLoop}`, `timeout 9 bash -c '${shLoop}'`, `echo 'unclosed ${loop}`,
  ]) assert.equal(await fired(c), true, c);
  assert.equal(await fired('cd d && node burn.mjs', root), true, 'after cd');
  assert.equal(await fired('cd d && node ./burn.mjs', root), true, 'after cd');
  assert.equal(await fired(`(cd ${dir}; python3 burn.py)`, root), true, 'after cd in a subshell');
  for (const c of [
    'cat ./burn.mjs', 'git add ./burn.mjs', 'rm ./burn.mjs', 'cat ./burn.mjs | head -5', 'grep -n for ./burn.mjs', 'git add ./burn.mjs && git commit -m x', 'node ok.mjs; rm ./burn.mjs', 'node ok.mjs burn.mjs',
    `git commit -m "${loop}"`, `git commit -m "$(cat <<'EOF'\n${loop}\n${pyLoop}\nEOF\n)"`, `cat > notes.md <<'EOF'\n${loop}\nEOF\ngit add notes.md`, `echo "${shLoop}"`, `grep -n "${loop}" ok.mjs`,
  ]) assert.equal(await fired(c), false, c);
  assert.equal(await fired('cd d && node burn.mjs', dir), true, 'a directory that does not exist falls back to the working directory');
});
