import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsIn } from './shell-line.mjs';

const cwd = '/repo';

test('commandsIn splits a line into commands with its working directory', () => {
  const out = commandsIn('git status', cwd);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].words, ['git', 'status']);
  assert.equal(out[0].dir, cwd);
});

test('commandsIn marks a piped reader as taking its stdin as data', () => {
  const out = commandsIn('echo hello | grep hello', cwd);
  assert.ok(out.some(c => c.words[0] === 'grep' && c.stdin === 'data'));
});

test('commandsIn returns the whole line as text with no words when syntax is unknown', () => {
  const line = "echo 'unterminated";
  assert.deepEqual(commandsIn(line, cwd).map(c => ({ words: c.words, text: c.text })), [{ words: [], text: line }]);
});

test('commandsIn tracks cd into a known directory', () => {
  const out = commandsIn('cd / && pwd', cwd);
  const pwd = out.find(c => c.words[0] === 'pwd');
  assert.ok(pwd);
  assert.equal(pwd.dir, '/');
});
