import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmp } from '../testkit.mjs';
import { writeAtomic } from './fs.mjs';

test('writeAtomic writes content, creates parent dirs, and keeps the default file mode for two-arg callers', () => {
  const root = tmp('fs-atomic-default-');
  const file = join(root, 'nested', 'target.txt');
  const prev = process.umask(0o022);
  try {
    writeAtomic(file, 'first\n');
    chmodSync(file, 0o600);
    writeAtomic(file, 'second\n');
  } finally {
    process.umask(prev);
  }
  assert.equal(readFileSync(file, 'utf8'), 'second\n');
  assert.equal(statSync(file).mode & 0o777, 0o644);
});

test('writeAtomic applies explicit mode regardless of umask and previous target mode', () => {
  const root = tmp('fs-atomic-mode-');
  const file = join(root, 'private.json');
  writeFileSync(file, 'old\n');
  chmodSync(file, 0o644);
  const prev = process.umask(0o077);
  try {
    writeAtomic(file, 'new\n', { mode: 0o640 });
  } finally {
    process.umask(prev);
  }
  assert.equal(readFileSync(file, 'utf8'), 'new\n');
  assert.equal(statSync(file).mode & 0o777, 0o640);
});

test('writeAtomic keeps the old target and removes the temp file when rename fails', t => {
  const root = tmp('fs-atomic-fail-');
  const dir = join(root, 'd');
  const file = join(dir, 'target.txt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, 'old\n');
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); });
  fs.renameSync = (from, to) => {
    if (to === file) throw new Error('synthetic rename failure');
    realRename(from, to);
  };
  syncBuiltinESMExports();
  assert.throws(() => writeAtomic(file, 'new\n'), /synthetic rename failure/);
  assert.equal(readFileSync(file, 'utf8'), 'old\n');
  assert.deepEqual(readdirSync(dir), ['target.txt']);
});
