// map contract: every repo path and relative link cited in docs/map.md exists. Used by: node --test bin/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from './infra/roots.mjs';

const REPO_ROOTS = ['bin/', 'docs/', 'tools/', 'config/', 'guards/', 'prompts/', 'hooks/', 'adapters/', 'plugin/', '.claude-plugin/'];
const LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;
const CODE_RE = /`([^`]+)`/g;
const PLACEHOLDER_RE = /[<*{}$…]/;

/** @param {string} markdown @param {string} root */
export function missingRefs(markdown, root) {
  const missing = [];
  for (const m of markdown.matchAll(LINK_RE)) {
    const target = m[1].split('#')[0];
    if (!target || /^[a-z]+:/i.test(target)) continue;
    if (!existsSync(join(root, 'docs', target))) missing.push(target);
  }
  for (const m of markdown.matchAll(CODE_RE)) {
    const span = m[1].trim();
    if (!REPO_ROOTS.some(p => span.startsWith(p)) || PLACEHOLDER_RE.test(span)) continue;
    if (!existsSync(join(root, span))) missing.push(span);
  }
  return missing;
}

function makeFixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'selene-map-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of files) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, '');
  }
  return dir;
}

test('map: accepts existing paths and links, and ignores placeholders, globs and URLs', t => {
  const dir = makeFixture(t, ['docs/policies/a.md', 'bin/feature/x.mjs', 'plugin/README.md']);
  const md = [
    'See [a](policies/a.md#part) and [p](https://example.com/x).',
    'Paths: `bin/feature/x.mjs`, `bin/feature/`, `plugin/README.md`.',
    'Dynamic: `bin/cmd/<name>.mjs`, `bin/feature/*.test.mjs`, `prompts/agents/<role>.md`.',
  ].join('\n');
  assert.deepEqual(missingRefs(md, dir), []);
});

test('map: reports a missing path and a missing link target', t => {
  const dir = makeFixture(t, ['docs/policies/a.md']);
  const md = 'See [gone](policies/gone.md) and `bin/missing.mjs`, plus `docs/missing-dir/`.';
  assert.deepEqual(missingRefs(md, dir), ['policies/gone.md', 'bin/missing.mjs', 'docs/missing-dir/']);
});

test('map: docs/map.md cites only paths that exist', () => {
  const md = readFileSync(join(ROOT, 'docs/map.md'), 'utf8');
  assert.deepEqual(missingRefs(md, ROOT), []);
});
