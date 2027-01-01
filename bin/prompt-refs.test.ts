import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, claudeEnv, runAsync as run, seedPinnedPstack, tmp as setupTmp } from './feature/setup/setup-helpers.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_TARGETS = ['CLAUDE.md', 'docs/policies', 'prompts'];
const EXAMPLE_MARKER = '<!-- example-path -->';
const SEGMENT = String.raw`[A-Za-z0-9_.-]*[A-Za-z0-9_-]`;
const PATH_TAIL = String.raw`${SEGMENT}(?:/${SEGMENT})*/?(?![A-Za-z0-9_/<$*{-]|\.[A-Za-z0-9_.<$*{-])`;
const PATH_START = String.raw`(?<![A-Za-z0-9_./~:-])`;
const FRAMEWORK_ROOT = String.raw`(?:\$\{BANK_FRAMEWORK:-\$HOME/\.config/luna-bank/framework\}|\$HOME/\.config/luna-bank/framework|~/\.config/luna-bank/framework|\$BANK_FRAMEWORK)`;
const PATH_RE = new RegExp(`${PATH_START}((?:bin|tools|prompts|config|guards|docs)/${PATH_TAIL})`, 'g');
const FRAMEWORK_RE = new RegExp(`${PATH_START}${FRAMEWORK_ROOT}/(${PATH_TAIL})`, 'g');
const MAP_PATH_RE = /^docs\/map(?:\.md|\/|$)/;
const FENCE_RE = /^(\s*)(`{3,})/;
const CODE_SPAN_RE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const BANK_COMMAND_RE = /(?<![\w./-])bank +([a-z][a-z-]*)/g;
const DOC_EXT_RE = /\.(md|json|html)$/;
const RETIRED_COMMANDS = [
  /\bluna-bank-framework\b/,
  /--measure\b/,
  /\blog-sweep\b/,
  /\bclean-rules\b/,
  /\bsession-analysis\b/,
  /\/curate\b/,
  /\bbank audit\b/,
  /\bbank curate\b/,
  /\bbank ui\b/,
  /\bbank project\b(?!\s+name\b)/,
  /\bbank tool-event\b/,
  /\bbank skills-sync\b/,
  /\bmigrate-colors\b/,
  /\bbank log-close\b/,
];
const BANK_SUBCOMMANDS = new Set([
  'context', 'group', 'check', 'search', 'sync', 'backlog', 'ledger', 'role-register', 'git-guard',
  'agent-isolation', 'handoff', 'recent', 'context-check', 'guard', 'setup', 'uninstall',
]);

const extractHits = (file: string, text: string) => {
  const lines = text.split('\n');
  const out: Array<{ file: string; line: number; ref: string; framework: boolean }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === EXAMPLE_MARKER) {
      i += 1;
      const open = i < lines.length ? FENCE_RE.exec(lines[i]) : null;
      if (open) {
        const closeRe = new RegExp(`^\\s*\`{${open[2].length},}\\s*$`);
        i += 1;
        while (i < lines.length && !closeRe.test(lines[i])) i += 1;
      }
      continue;
    }
    if (line.includes(EXAMPLE_MARKER)) continue;
    const hits = [];
    for (const m of line.matchAll(FRAMEWORK_RE)) hits.push({ idx: m.index, ref: m[1], framework: true });
    for (const m of line.matchAll(PATH_RE)) {
      if (MAP_PATH_RE.test(m[1])) continue;
      hits.push({ idx: m.index, ref: m[1], framework: false });
    }
    hits.sort((a, b) => a.idx - b.idx);
    for (const h of hits) out.push({ file, line: i + 1, ref: h.ref, framework: h.framework });
  }
  return out;
};

export const extractPromptPaths = (file: string, text: string) =>
  extractHits(file, text).map(({ file: f, line, ref }) => ({ file: f, line, ref }));

export const extractFrameworkPaths = (file: string, text: string) =>
  extractHits(file, text).filter(h => h.framework).map(({ file: f, line, ref }) => ({ file: f, line, ref }));

export const resolvePromptPath = (ref: string, repoRoot: string = root) =>
  existsSync(resolve(repoRoot, ref)) ? null : `file missing: ${ref}`;

export const retiredCommands = (text: string) => {
  const hits: Array<{ line: number; match: string }> = [];
  text.split('\n').forEach((line, i) => {
    for (const re of RETIRED_COMMANDS) {
      const m = re.exec(line);
      if (m) hits.push({ line: i + 1, match: m[0] });
    }
  });
  return hits;
};

export const bankSubcommands = (text: string) => {
  const hits: Array<{ line: number; sub: string }> = [];
  let fenceLen = 0;
  text.split('\n').forEach((line, i) => {
    const ticks = FENCE_RE.exec(line)?.[2].length ?? 0;
    if (!fenceLen && ticks) { fenceLen = ticks; return; }
    if (fenceLen && ticks >= fenceLen) { fenceLen = 0; return; }
    const code = fenceLen ? [line] : [...line.matchAll(CODE_SPAN_RE)].map(m => m[2]);
    for (const part of code) {
      for (const m of part.matchAll(BANK_COMMAND_RE)) hits.push({ line: i + 1, sub: m[1] });
    }
  });
  return hits;
};

export const unknownBankSubcommands = (text: string) => bankSubcommands(text).filter(h => !BANK_SUBCOMMANDS.has(h.sub));

const walk = (target: string): string[] => {
  const full = resolve(root, target);
  if (!existsSync(full)) return [];
  const st = statSync(full);
  if (st.isFile()) return [target];
  return readdirSync(full, { withFileTypes: true }).flatMap(e => {
    const child = join(target, e.name);
    if (e.isDirectory()) return walk(child);
    return e.isFile() && DOC_EXT_RE.test(e.name) ? [child] : [];
  });
};

export const scanFiles = (targets = SCAN_TARGETS) => targets.flatMap(walk);

export const collectPromptPaths = (targets = SCAN_TARGETS) =>
  scanFiles(targets).flatMap(f => extractPromptPaths(f, readFileSync(resolve(root, f), 'utf8')));

export const collectFrameworkPaths = (targets = SCAN_TARGETS) =>
  scanFiles(targets).flatMap(f => extractFrameworkPaths(f, readFileSync(resolve(root, f), 'utf8')));

test('prompt-refs: extracts repo paths and framework-install paths, skips foreign prefixes, placeholders, generic map paths, and example markers', () => {
  const sample = [
    'See `bin/bank.ts` and `prompts/agents/implementer.md`.',
    'Framework: `~/.config/luna-bank/framework/prompts/pstack/models.md`.',
    'Home: `$HOME/.config/luna-bank/framework/bin/bank.ts` and `$BANK_FRAMEWORK/bin/entity/pstack-models.ts`.',
    'Default: `node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/bin/bank.ts"`.',
    'Ignore `audit/guards/ledger.json` and `a/bin/x.ts`.',
    'Ignore `bank:config/CLAUDE.md` but check `docs/policies/prompt-standards.md` and `docs/missing-thing.md`.',
    'Example: `prompts/protocol/protocol.md` <!-- example-path -->',
    'Dynamic: `prompts/agents/<role>.md`, `~/.config/luna-bank/framework/prompts/agents/<role>.md` and `bin/feature/${dir}/x.ts`.',
    'Generic map paths: `docs/map.md` and `docs/map/area.md`.',
  ].join('\n');
  assert.deepEqual(extractPromptPaths('docs/policies/x.md', sample), [
    { file: 'docs/policies/x.md', line: 1, ref: 'bin/bank.ts' },
    { file: 'docs/policies/x.md', line: 1, ref: 'prompts/agents/implementer.md' },
    { file: 'docs/policies/x.md', line: 2, ref: 'prompts/pstack/models.md' },
    { file: 'docs/policies/x.md', line: 3, ref: 'bin/bank.ts' },
    { file: 'docs/policies/x.md', line: 3, ref: 'bin/entity/pstack-models.ts' },
    { file: 'docs/policies/x.md', line: 4, ref: 'bin/bank.ts' },
    { file: 'docs/policies/x.md', line: 6, ref: 'docs/policies/prompt-standards.md' },
    { file: 'docs/policies/x.md', line: 6, ref: 'docs/missing-thing.md' },
  ]);
  assert.deepEqual(extractPromptPaths('docs/policies/x.md', 'Generic map paths: `docs/map.md` and `docs/map/area.md`.\n'), []);
});

test('prompt-refs: extracts extensionless files and directories, skips placeholders, elisions, foreign prefixes, map paths and example markers', () => {
  const sample = [
    'Read `prompts/pstack/version` and `prompts/pstack/missing-version`.',
    'Installed: `~/.config/luna-bank/framework/prompts/pstack/version`; thin descriptors live in `bin/cmd/`.',
    'Unquoted at a sentence end: prompts/pstack/version.',
    'Dynamic: `prompts/agents/<role>`, `prompts/agents/x-<role>`, `bin/feature/${dir}/x`, `bin/feature/*`, `docs/<p>/` and `prompts/...`.',
    'Foreign: `audit/guards/ledger`, `a/bin/x` and `bank:config/CLAUDE`.',
    'Generic map paths: `docs/map` and `docs/map/`.',
    'Bare roots: `bin/`, `docs/`.',
    'Example: `prompts/pstack/sample` <!-- example-path -->',
  ].join('\n');
  assert.deepEqual(extractPromptPaths('docs/policies/x.md', sample), [
    { file: 'docs/policies/x.md', line: 1, ref: 'prompts/pstack/version' },
    { file: 'docs/policies/x.md', line: 1, ref: 'prompts/pstack/missing-version' },
    { file: 'docs/policies/x.md', line: 2, ref: 'prompts/pstack/version' },
    { file: 'docs/policies/x.md', line: 2, ref: 'bin/cmd/' },
    { file: 'docs/policies/x.md', line: 3, ref: 'prompts/pstack/version' },
  ]);
});

test('prompt-refs: standalone example-path marker skips next line or fenced block only', () => {
  const sample = [
    '<!-- example-path -->',
    '=== "2. Descriptor (`bin/cmd/scan.ts`)"',
    'Real after tab: `bin/bank.ts`.',
    '    <!-- example-path -->',
    '    ```text',
    '    bin/entity/a.ts:1: entity imports feature (bin/feature/b.ts)',
    '    ```',
    '    Real after fence: `prompts/agents/reviewer.md`.',
  ].join('\n');
  assert.deepEqual(extractPromptPaths('docs/policies/x.md', sample), [
    { file: 'docs/policies/x.md', line: 3, ref: 'bin/bank.ts' },
    { file: 'docs/policies/x.md', line: 8, ref: 'prompts/agents/reviewer.md' },
  ]);
});

test('prompt-refs: extracts only framework-install paths when asked', () => {
  const sample = 'Repo `bin/bank.ts`; install `~/.config/luna-bank/framework/prompts/pstack/models.md` and `${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/bin/entity/pstack-models.ts`.';
  assert.deepEqual(extractFrameworkPaths('docs/policies/x.md', sample), [
    { file: 'docs/policies/x.md', line: 1, ref: 'prompts/pstack/models.md' },
    { file: 'docs/policies/x.md', line: 1, ref: 'bin/entity/pstack-models.ts' },
  ]);
});

test('prompt-refs: missing static path fails resolution', () => {
  assert.equal(resolvePromptPath('bin/bank.ts', root), null);
  assert.equal(resolvePromptPath('prompts/protocol/protocol.md', root), 'file missing: prompts/protocol/protocol.md');
  assert.equal(resolvePromptPath('docs/missing-thing.md', root), 'file missing: docs/missing-thing.md');
  assert.equal(resolvePromptPath('prompts/pstack/version', root), null);
  assert.equal(resolvePromptPath('prompts/pstack/missing-version', root), 'file missing: prompts/pstack/missing-version');
});

test('prompt-refs: every repo file path in CLAUDE.md, docs/policies and prompts resolves at the repo root', t => {
  const refs = collectPromptPaths();
  assert.ok(refs.length >= 20, `expected >=20 refs, got ${refs.length}`);
  t.diagnostic(`prompt-refs scanned: ${refs.length} refs`);
  const bad = refs.flatMap(({ file, line, ref }) => {
    const err = resolvePromptPath(ref, root);
    return err ? [`${file}:${line}: ${err}`] : [];
  });
  assert.deepEqual(bad, []);
});

test('prompt-refs: after bank setup every framework path resolves through the temp HOME to this repo', async t => {
  const home = setupTmp();
  seedPinnedPstack(home);
  const r = await run(claudeEnv(home), 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const framework = join(home, '.config/luna-bank/framework');
  const repoReal = realpathSync(ROOT_DIR);
  assert.equal(realpathSync(framework), repoReal);
  const refs = collectFrameworkPaths();
  assert.ok(refs.length >= 10, `expected >=10 framework refs, got ${refs.length}`);
  t.diagnostic(`prompt-refs framework paths checked: ${refs.length}`);
  const bad = refs.flatMap(({ file, line, ref }) => {
    const target = join(framework, ref);
    if (!existsSync(target)) return [`${file}:${line}: framework path missing: ${ref}`];
    const real = realpathSync(target);
    const expected = realpathSync(resolve(ROOT_DIR, ref));
    return real === expected && real.startsWith(`${repoReal}/`) ? [] : [`${file}:${line}: framework path resolves elsewhere: ${ref} -> ${real}`];
  });
  assert.deepEqual(bad, []);
});

test('prompt-refs: retired command detector flags a sample and leaves a clean sample alone', () => {
  const flagged = retiredCommands('Run `bank ui` on the status bullet.\nNever edit with --measure here.\nThe luna-bank-framework repo moved.\n  - `migrate-colors`: backfill colors.\n');
  assert.deepEqual(flagged, [
    { line: 1, match: 'bank ui' },
    { line: 2, match: '--measure' },
    { line: 3, match: 'luna-bank-framework' },
    { line: 4, match: 'migrate-colors' },
  ]);
  assert.deepEqual(retiredCommands('The bank project name heads the note.\nThe luna-bank framework guide.\nMigrate colors by hand.\n').length, 0);
});

test('prompt-refs: scanned files name no retired command', t => {
  const files = scanFiles();
  const bad = files.flatMap(f =>
    retiredCommands(readFileSync(resolve(root, f), 'utf8')).map(h => `${f}:${h.line}: ${h.match}`),
  );
  t.diagnostic(`prompt-refs scanned: ${files.length} files`);
  assert.deepEqual(bad, []);
});

test('prompt-refs: bank subcommands are read from inline code and fenced blocks, never from prose', () => {
  const sample = [
    'Run `bank backlog show <id>`, then `cd x && bank audit`.',
    'The bank project name heads the note; `~/bank` holds it.',
    '  ```sh',
    '  bank curate --all',
    '  ```',
    'After the fence, a bank rule is prose and `bank role-register` is code.',
  ].join('\n');
  assert.deepEqual(bankSubcommands(sample), [
    { line: 1, sub: 'backlog' },
    { line: 1, sub: 'audit' },
    { line: 4, sub: 'curate' },
    { line: 6, sub: 'role-register' },
  ]);
  assert.deepEqual(unknownBankSubcommands(sample), [
    { line: 1, sub: 'audit' },
    { line: 4, sub: 'curate' },
  ]);
});

test('prompt-refs: every bank subcommand in scanned files is a kept or planned one', t => {
  const texts = scanFiles().map(f => ({ file: f, text: readFileSync(resolve(root, f), 'utf8') }));
  const found = texts.flatMap(({ text }) => bankSubcommands(text));
  assert.ok(found.length >= 20, `expected >=20 bank commands, got ${found.length}`);
  t.diagnostic(`prompt-refs scanned: ${found.length} bank commands`);
  const bad = texts.flatMap(({ file, text }) =>
    unknownBankSubcommands(text).map(h => `${file}:${h.line}: bank ${h.sub}`),
  );
  assert.deepEqual(bad, []);
});
