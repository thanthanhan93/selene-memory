import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const repoFW = resolve(HERE, '../../..');
const FW = process.env.BANK_FRAMEWORK || (existsSync(join(repoFW, 'bin/bank.ts')) ? repoFW : join(homedir(), '.config/luna-bank/framework'));
const load = (rel: string) => import(pathToFileURL(join(FW, rel)).href);
const { parse } = await load('bin/infra/frontmatter.ts');
const { runFixtures, decide } = await load('bin/feature/guard/guard-check.ts');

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
  const ev = (command: string) => ({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command } });
  assert.equal((await decide(guard, ev('node ./burn.mjs'))).fire, true);
  assert.equal((await decide(guard, ev('sh ./run-burn.sh'))).fire, true);
  assert.equal((await decide(guard, ev('node ./ok.mjs'))).fire, false);
});

test('blocks a line that writes a burning file and then runs a program, whatever name the program finds the file by', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-load-block-'));
  const loop = ['for', '(;;)', '{}'].join(''), shLoop = ['while true', 'do :', 'done'].join('; ');
  writeFileSync(join(dir, 'burn.mjs'), `${loop}\n`);
  const fired = async (command: string) => (await decide(guard, { hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command } })).fire;
  const write = (file: string, text: string) => `cat > ${file} <<'EOF'\n${text}\nEOF\n`;
  for (const c of [
    write('b.test.mjs', loop) + 'node --test', write('b.test.mjs', loop) + 'npm test', write('index.js', loop) + 'node .', write('b.js', loop) + 'node b',
    write('b.js', loop) + 'node -e "require(\'./b.js\')"', write('d/b.sh', shLoop) + 'bash d/*.sh', write('Makefile', `x:\n\t${shLoop}`) + 'make x', write('Makefile', `x:\n\t${shLoop}`) + 'make',
    'cp ./burn.mjs index.js && node .',
  ]) assert.equal(await fired(c), true, c);
  assert.equal(await fired(write('ok.mjs', 'console.log(1);') + 'node ok.mjs'), false);
});

test('allows a command that only parses a script; blocks one that also runs it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-load-block-'));
  writeFileSync(join(dir, 'burn.mjs'), `${['for', '(;;)', '{}'].join('')}\n`);
  writeFileSync(join(dir, 'ok.mjs'), 'console.log(1);\n');
  const fired = async (command: string) => (await decide(guard, { hook_event_name: 'PreToolUse', session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command } })).fire;
  for (const c of [
    'node --check burn.mjs', 'node --check ./burn.mjs && echo ok', 'node -c burn.mjs', 'timeout 5 node --check burn.mjs', 'bash -n burn.mjs', 'sh -n ./burn.mjs', 'python3 -m json.tool burn.mjs', 'python3 -m json.tool ./burn.mjs | head -3',
  ]) assert.equal(await fired(c), false, c);
  for (const c of [
    'node burn.mjs --check', 'node --check ok.mjs; node burn.mjs', 'node --check burn.mjs && node burn.mjs', 'node --check --import ./burn.mjs ok.mjs', 'node -r ./burn.mjs --check ok.mjs', 'NODE_OPTIONS="--import ./burn.mjs" node --check ok.mjs', 'env NODE_OPTIONS=--import=./burn.mjs node --check ok.mjs',
    'node --check $FLAGS ./burn.mjs', 'bash burn.mjs -n', 'bash -n ok.mjs; bash burn.mjs', 'python3 burn.mjs -m json.tool', 'python3 -m runpy ./burn.mjs',
  ]) assert.equal(await fired(c), true, c);
});

test('blocks a script or text that burns only when the command runs it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'host-load-block-')), dir = join(root, 'd');
  mkdirSync(dir);
  const loop = ['for', '(;;)', '{}'].join(''), pyLoop = ['while True', ' pass'].join(':'), shLoop = ['while true', 'do :', 'done'].join('; ');
  writeFileSync(join(dir, 'burn.mjs'), `${loop}\n`);
  writeFileSync(join(dir, 'burn.py'), `import os\n${pyLoop.replace(': ', ':\n    ')}\n`);
  writeFileSync(join(dir, 'burn.sh'), `${shLoop}\n`);
  writeFileSync(join(dir, 'ok.mjs'), 'console.log(1);\n');
  const fired = async (command: string, cwd = dir) => (await decide(guard, { hook_event_name: 'PreToolUse', session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command } })).fire;
  for (const c of [
    'node burn.mjs', 'python3 burn.py', 'python3 -u ./burn.py', 'bash burn.sh', '. burn.sh', './burn.sh',
    'timeout 5 node burn.mjs', 'nohup node burn.mjs &', 'A=1 node burn.mjs', 'ls\nnode burn.mjs', '(node burn.mjs)', 'for i in 1 2; do node burn.mjs & done',
    'node burn.mjs | tee log', 'cat ./burn.mjs | node', 'cp ./burn.mjs ./b.mjs && node ./b.mjs', 'cat ./burn.mjs > b.mjs; node b.mjs', 'f=./burn.mjs; node $f',
    'for f in ./burn.mjs; do node $f; done', 'ls ./burn.mjs | xargs node', 'some-runner ./burn.mjs', 'script/test ./burn.mjs', 'if [[ -f ./burn.mjs ]] node ./burn.mjs',
    `awk 'BEGIN { ${['while', '(1)', '{}'].join('')} }'`, `awk 'BEGIN { ${loop} }'`,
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
  assert.equal(await fired(`sed -n '/${'e'.repeat(400_000)}/p' ok.mjs; node burn.mjs`), true, 'judged within the time limit of a check');
  assert.equal(await fired('cd d && node burn.mjs', dir), true, 'a directory that does not exist falls back to the working directory');
});

test('finds a script in the hook working directory when the command moved to an empty directory and back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'host-load-block-'));
  mkdirSync(join(root, 'd'));
  writeFileSync(join(root, 'burn.mjs'), `${['for', '(;;)', '{}'].join('')}\n`);
  const fired = async (command: string) => (await decide(guard, { hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_name: 'Bash', tool_input: { command } })).fire;
  assert.equal(await fired('cd d && bash -c "cd .. && node ./burn.mjs"'), true);
  for (const c of ['cd d && cat ../burn.mjs', 'cd d && git add ../burn.mjs', 'cd d && rm ../burn.mjs', 'cd d && bash -c "cd .. && cat ./burn.mjs"', 'cd d && bash -c "cd .. && git add ./burn.mjs"', 'cd d && bash -c "cd .. && rm ./burn.mjs"'])
    assert.equal(await fired(c), false, c);
});
