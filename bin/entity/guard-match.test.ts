import test from 'node:test';
import assert from 'node:assert/strict';
import { matchGuard, matchError, hasMatch } from './guard-match.ts';

const ev = (tool_name: string, tool_input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ session_id: 's1', cwd: '/r', hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });

test('hasMatch: true only when a key holds a non-empty string or list', () => {
  assert.equal(hasMatch({}), false);
  assert.equal(hasMatch({ 'match-tool': '' }), false);
  assert.equal(hasMatch({ 'match-tool': [] }), false);
  assert.equal(hasMatch({ 'match-tool': 'Bash' }), true);
  assert.equal(hasMatch({ 'match-path': ['a'] }), true);
});

test('no match key: true for any object event, false for null, undefined and a string', () => {
  assert.equal(matchGuard({}, ev('Bash')), true);
  assert.equal(matchGuard({}, null), false);
  assert.equal(matchGuard({}, undefined), false);
  assert.equal(matchGuard({}, 'x'), false);
});

test('tool: exact and case-sensitive, list is any-of, an event with no tool_name fails', () => {
  assert.equal(matchGuard({ 'match-tool': 'Bash' }, ev('Bash')), true);
  assert.equal(matchGuard({ 'match-tool': 'Bash' }, ev('bash')), false);
  assert.equal(matchGuard({ 'match-tool': ['Edit', 'Write'] }, ev('Write')), true);
  assert.equal(matchGuard({ 'match-tool': 'Bash' }, { prompt: 'hi', hook_event_name: 'UserPromptSubmit' }), false);
});

test('path: relative glob matches the cwd-relative form', () => {
  const fm = { 'match-path': 'src/**/*.ts' };
  assert.equal(matchGuard(fm, ev('Edit', { file_path: '/r/src/a/b.ts' })), true);
  assert.equal(matchGuard(fm, ev('Edit', { file_path: '/r/lib/a.ts' })), false);
  assert.equal(matchGuard({ 'match-path': 'src/**' }, ev('Edit', { file_path: '/etc/x' })), false);
});

test('path: absolute glob and dotfile', () => {
  assert.equal(matchGuard({ 'match-path': '/r/src/**' }, ev('Edit', { file_path: '/r/src/a.ts' })), true);
  assert.equal(matchGuard({ 'match-path': '**/.env' }, ev('Edit', { file_path: '/r/.env' })), true);
});

test('path: spaces and unicode', () => {
  assert.equal(matchGuard({ 'match-path': 'dé x/*.ts' }, ev('Edit', { file_path: '/r/dé x/ü.ts' })), true);
});

test('path: file_path, path and notebook_path are all read; a missing or non-string path fails', () => {
  const fm = { 'match-path': 'a/*' };
  assert.equal(matchGuard(fm, ev('Edit', { file_path: '/r/a/x' })), true);
  assert.equal(matchGuard(fm, ev('Grep', { path: '/r/a/x' })), true);
  assert.equal(matchGuard(fm, ev('NotebookEdit', { notebook_path: '/r/a/x' })), true);
  assert.equal(matchGuard(fm, ev('Edit', { file_path: 5 })), false);
  assert.equal(matchGuard(fm, { ...ev('Edit'), tool_input: undefined }), false);
});

test('command: regex is anchored to the whole string, newline needs an explicit group', () => {
  assert.equal(matchGuard({ 'match-command': '^git push\\b' }, ev('Bash', { command: 'git push origin' })), true);
  assert.equal(matchGuard({ 'match-command': '^git push\\b' }, ev('Bash', { command: 'echo ok\ngit push' })), false);
  assert.equal(matchGuard({ 'match-command': '(^|\\n)git push' }, ev('Bash', { command: 'echo ok\ngit push' })), true);
});

test('command: quotes, unicode and empty command', () => {
  assert.equal(matchGuard({ 'match-command': "a'b é" }, ev('Bash', { command: `echo "a'b é"` })), true);
  assert.equal(matchGuard({ 'match-command': '^$' }, ev('Bash', { command: '' })), true);
  assert.equal(matchGuard({ 'match-command': 'x' }, ev('Bash', { command: 7 })), false);
});

test('content: Write content, Edit new_string, MultiEdit edits and prompt are all read', () => {
  const fm = { 'match-content': 'secret' };
  assert.equal(matchGuard(fm, ev('Write', { content: 'a secret b' })), true);
  assert.equal(matchGuard(fm, ev('Edit', { new_string: 'a secret b' })), true);
  assert.equal(matchGuard(fm, ev('MultiEdit', { edits: [{ new_string: 'no' }, { new_string: 'secret' }] })), true);
  assert.equal(matchGuard(fm, { hook_event_name: 'UserPromptSubmit', prompt: 'my secret' }), true);
  assert.equal(matchGuard(fm, ev('Bash', { command: 'ls' })), false);
  assert.equal(matchGuard({ 'match-content': 'x' }, { hook_event_name: 'UserPromptSubmit', prompt: '' }), false);
  assert.equal(matchGuard({ 'match-content': 'secret' }, { hook_event_name: 'UserPromptSubmit', tool_input: null, prompt: 'my secret' }), true);
});

test('keys are AND, list inside a key is OR', () => {
  const fm = { 'match-tool': 'Bash', 'match-command': ['rm', 'mv'] };
  assert.equal(matchGuard(fm, ev('Bash', { command: 'rm -rf' })), true);
  assert.equal(matchGuard(fm, ev('Bash', { command: 'ls' })), false);
  assert.equal(matchGuard(fm, ev('Edit', { command: 'rm' })), false);
});

test('a key that cannot compile never throws and does not match', () => {
  assert.equal(matchGuard({ 'match-command': '(' }, ev('Bash', { command: 'x' })), false);
});

test('matchError names it', () => {
  assert.equal(matchError({ 'match-command': '(' }), 'bad-regex:match-command');
  assert.equal(matchError({ 'match-content': '[' }), 'bad-regex:match-content');
  assert.equal(matchError({}), '');
  assert.equal(matchError({ 'match-command': '^a{1,2}$' }), '');
});
