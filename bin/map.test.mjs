// map contract: every repo path, bare file name, relative link (with its heading) and scoped code symbol cited in docs/map.md exists. Used by: node --test bin/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from './infra/roots.mjs';

const REPO_ROOTS = ['bin/', 'docs/', 'tools/', 'config/', 'guards/', 'prompts/', 'hooks/', 'adapters/', 'plugin/', '.claude-plugin/'];
const DATA_NAMES = new Set(['group.json', 'guide.md', 'inbox.jsonl', 'cases.jsonl', 'overview.md', 'SOUL.md', 'learn-index.json']);
const LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;
const CODE_RE = /`([^`]+)`/g;
const FILE_NAME_RE = /^[A-Za-z0-9_.-]+\.(mjs|js|md|json)$/;
const PLACEHOLDER_RE = /[<*{}$…]/;
const SKIP_DIRS = new Set(['node_modules', '.git', '.worktrees', '.cache']);
const SYMBOL_SECTIONS = new Set(['Change recipes', 'Mental model and main flows']);
const SYMBOL_SRC_DIRS = ['bin', 'plugin', 'adapters'];
const SYMBOL_RE = /^(?:[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[A-Z]{3,}[A-Z0-9]*)$/;
const IDENT_RE = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;

/** @param {string} text */
const slug = text => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');

/** @param {string} dir @param {Set<string>} out */
function collectBasenames(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) collectBasenames(join(dir, e.name), out);
    } else {
      out.add(e.name);
    }
  }
  return out;
}

/** @param {string} file */
function headingSlugs(file) {
  const text = readFileSync(file, 'utf8');
  return new Set([...text.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map(m => slug(m[1])));
}

/** @param {string} markdown @param {string} root */
export function missingRefs(markdown, root) {
  const missing = [];
  const basenames = collectBasenames(root, new Set());
  for (const m of markdown.matchAll(LINK_RE)) {
    const [path, fragment] = m[1].split('#');
    if (!path || /^[a-z]+:/i.test(path)) continue;
    const full = join(root, 'docs', path);
    if (!existsSync(full)) {
      missing.push(path);
    } else if (fragment && path.endsWith('.md') && !headingSlugs(full).has(fragment)) {
      missing.push(`${m[1]}`);
    }
  }
  for (const m of markdown.matchAll(CODE_RE)) {
    const span = m[1].trim();
    if (PLACEHOLDER_RE.test(span)) continue;
    if (REPO_ROOTS.some(p => span.startsWith(p))) {
      if (!existsSync(join(root, span))) missing.push(span);
    } else if (FILE_NAME_RE.test(span) && !(DATA_NAMES.has(span) || existsSync(join(root, span)) || basenames.has(span))) {
      missing.push(span);
    }
  }
  return missing;
}

function makeFixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'selene-map-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** @param {string} markdown @param {Set<string>} names */
function sectionText(markdown, names) {
  const out = [];
  let active = false;
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      active = names.has(h[1]);
      continue;
    }
    if (active) out.push(line);
  }
  return out.join('\n');
}

/** @param {string} dir @param {Set<string>} out */
function collectIdentifiers(dir, out) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) collectIdentifiers(join(dir, e.name), out);
    } else if ((e.name.endsWith('.mjs') || e.name.endsWith('.js')) && e.name !== 'map.test.mjs') {
      const text = readFileSync(join(dir, e.name), 'utf8');
      for (const m of text.matchAll(IDENT_RE)) out.add(m[0]);
    }
  }
  return out;
}

/** @param {string} markdown @param {string} root */
export function missingSymbols(markdown, root) {
  const body = sectionText(markdown, SYMBOL_SECTIONS);
  if (!body) return [];
  const identifiers = new Set();
  for (const rel of SYMBOL_SRC_DIRS) collectIdentifiers(join(root, rel), identifiers);
  const missing = [];
  for (const m of body.matchAll(CODE_RE)) {
    const span = m[1].trim();
    if (!SYMBOL_RE.test(span)) continue;
    if (!identifiers.has(span)) missing.push(span);
  }
  return [...new Set(missing)];
}

test('map: accepts existing paths, bare names and anchored links, and ignores placeholders, globs, data names and URLs', t => {
  const dir = makeFixture(t, {
    'docs/policies/a.md': '# Policies\n\n## Start here\n',
    'bin/feature/x.mjs': '',
    'bin/entity/helper.mjs': '',
    'plugin/README.md': '',
    'CLAUDE.md': '',
  });
  const md = [
    'See [a](policies/a.md#start-here) and [p](https://example.com/x).',
    'Paths: `bin/feature/x.mjs`, `bin/feature/`, `plugin/README.md`, `helper.mjs`, `CLAUDE.md`.',
    'Dynamic: `bin/cmd/<name>.mjs`, `bin/feature/*.test.mjs`, `prompts/agents/<role>.md`.',
    'Data names: `guide.md`, `group.json`, `SOUL.md`.',
  ].join('\n');
  assert.deepEqual(missingRefs(md, dir), []);
});

test('map: reports a missing path, missing bare file, missing link target and missing heading', t => {
  const dir = makeFixture(t, { 'docs/policies/a.md': '# Policies\n\n## Start here\n' });
  const md = [
    'See [gone](policies/gone.md), [bad anchor](policies/a.md#nowhere) and [ok](policies/a.md#policies).',
    'Paths: `bin/missing.mjs`, `lost.mjs`, `docs/missing-dir/`.',
  ].join('\n');
  assert.deepEqual(missingRefs(md, dir), ['policies/gone.md', 'policies/a.md#nowhere', 'bin/missing.mjs', 'lost.mjs', 'docs/missing-dir/']);
});

test('map: docs/map.md cites only paths that exist', () => {
  const md = readFileSync(join(ROOT, 'docs/map.md'), 'utf8');
  assert.deepEqual(missingRefs(md, ROOT), []);
});

test('map: missingSymbols accepts present symbols and reports missing ones in scoped sections', t => {
  const dir = makeFixture(t, {
    'bin/a.mjs': 'export const ROLE_MODES = {};\nexport function runLearn() {}\n',
    'plugin/b.mjs': 'export const HANDLERS = {};\n',
  });
  const md = [
    '## Start here by task',
    'Ignored outside scope: `ghostSymbol`.',
    '## Change recipes',
    'Use `ROLE_MODES` and `deletedConst`.',
    '## Mental model and main flows',
    'Flow: `runLearn` -> `HANDLERS` -> `goneHelper`.',
  ].join('\n');
  assert.deepEqual(missingSymbols(md, dir), ['deletedConst', 'goneHelper']);
});

test('map: docs/map.md cites only code symbols that exist', () => {
  const md = readFileSync(join(ROOT, 'docs/map.md'), 'utf8');
  assert.deepEqual(missingSymbols(md, ROOT), []);
});
