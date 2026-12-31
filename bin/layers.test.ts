import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const req = createRequire(import.meta.url);
const { parseForESLint } = req('@babel/eslint-parser');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_BIN_DIRS = new Set(['cmd', 'feature', 'entity', 'infra', 'testkit']);
const ALLOWED_BIN_ROOT_FILES = new Set(['bank.ts', 'registry.ts']);
const SCAN_DIRS = ['bin', 'tools', 'guards', 'adapters', 'plugin'];
const SKIP_DIRS = new Set(['node_modules', '.cache', '.worktrees', '.git']);

const ACTION_LEDGER_REASON = 'test checks CLI detection and ledger file path layout';
const GUARD_SIGNAL_REASON = 'test checks signal constants, sid sanitizing, and dir path';
const ROLE_MAP_REASON = 'test stages session-handle files directly under the handle dir';
const CHECK_REASON = 'test asserts checkData, protocolProblems, and formatCheck output directly';

export const EXPORT_ALLOWLIST = [
  { file: 'bin/entity/action-ledger.ts', name: 'detectCli', reason: ACTION_LEDGER_REASON },
  { file: 'bin/entity/action-ledger.ts', name: 'actionLedgerDir', reason: ACTION_LEDGER_REASON },
  { file: 'bin/entity/action-ledger.ts', name: 'actionLedgerFile', reason: ACTION_LEDGER_REASON },
  { file: 'bin/entity/bot.ts', name: 'BOT_SOUL_START', reason: 'test asserts shared SOUL block start marker' },
  { file: 'bin/entity/bot.ts', name: 'BOT_SOUL_END', reason: 'test asserts shared SOUL block end marker' },
  { file: 'bin/entity/bot.ts', name: 'BOT_SOUL_BLOCK_NOTE', reason: 'test asserts shared SOUL block note text' },
  { file: 'bin/entity/bot.ts', name: 'BOT_SOUL_GENERATED_LINE', reason: 'test asserts generated SOUL header text' },
  { file: 'bin/entity/bot.ts', name: 'readBotConfig', reason: 'test verifies bot config parsing and defaults' },
  { file: 'bin/entity/group-memory.ts', name: 'readInbox', reason: 'test checks malformed inbox lines are skipped' },
  { file: 'bin/entity/guard-lint.ts', name: 'witnessProblem', reason: 'test checks witness validation rules directly' },
  { file: 'bin/entity/guard-signal.ts', name: 'SIGNAL_KINDS', reason: GUARD_SIGNAL_REASON },
  { file: 'bin/entity/guard-signal.ts', name: 'DETAIL_MAX', reason: GUARD_SIGNAL_REASON },
  { file: 'bin/entity/guard-signal.ts', name: 'sidSafe', reason: GUARD_SIGNAL_REASON },
  { file: 'bin/entity/guard-signal.ts', name: 'signalDir', reason: GUARD_SIGNAL_REASON },
  { file: 'bin/entity/guard.ts', name: 'guardsDir', reason: 'test checks guards dir path resolves to <root>/guards' },
  { file: 'bin/entity/guard.ts', name: 'declVersion', reason: 'test checks 8-hex declaration hash stability' },
  { file: 'bin/entity/learn-incidents.ts', name: 'INCIDENT_VERSION', reason: 'exported contract constant verified by unit tests' },
  { file: 'bin/entity/learn-incidents.ts', name: 'INCIDENT_KINDS', reason: 'exported contract constant verified by unit tests' },
  { file: 'bin/entity/learn-incidents.ts', name: 'incidentsPath', reason: 'test checks private incidents store path and file mode' },
  { file: 'bin/entity/learn-receipt.ts', name: 'receiptPath', reason: 'test verifies receipt path layout and input validation' },
  { file: 'bin/entity/learn-receipt.ts', name: 'readReceipt', reason: 'test verifies durable receipt round-trip and missing vs empty' },
  { file: 'bin/entity/log-list.ts', name: 'recentData', reason: 'test imports it dynamically in evalIn subprocess' },
  { file: 'bin/entity/log.ts', name: 'setClosedFrontmatter', reason: 'test checks closed-stamp frontmatter round trip' },
  { file: 'bin/entity/note.ts', name: 'factSources', reason: 'test checks fact source extraction helper' },
  { file: 'bin/entity/note.ts', name: 'SUMMARY_MAX', reason: 'test checks summary warning threshold boundary' },
  { file: 'bin/entity/owner-events.ts', name: 'OWNER_EVENT_VERSION', reason: 'test checks versioned owner-event contract constant' },
  { file: 'bin/entity/owner-events.ts', name: 'writeEventsState', reason: 'test verifies per-group events-state.json persistence' },
  { file: 'bin/entity/pstack-models.ts', name: 'modelNames', reason: 'test checks panel splitting and effort/variant stripping' },
  { file: 'bin/entity/role-map.ts', name: 'sessionHandleDir', reason: ROLE_MAP_REASON },
  { file: 'bin/entity/role-map.ts', name: 'sessionHandlePath', reason: ROLE_MAP_REASON },
  { file: 'bin/entity/action-ledger.ts', name: 'LedgerEntry', reason: 'core domain type for callers and later phases' },
  { file: 'bin/entity/backlog.ts', name: 'Ticket', reason: 'core domain type for callers and later phases' },
  { file: 'bin/entity/guard.ts', name: 'Guard', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/bank/check.ts', name: 'protocolProblems', reason: CHECK_REASON },
  { file: 'bin/feature/bank/check.ts', name: 'checkData', reason: CHECK_REASON },
  { file: 'bin/feature/bank/check.ts', name: 'formatCheck', reason: CHECK_REASON },
  { file: 'bin/feature/group/learn-model.ts', name: 'askAgy', reason: 'test checks agy stream-json stdin handling' },
  { file: 'bin/feature/group/learn-model.ts', name: 'measureRequestBytes', reason: 'test checks full serialized request byte framing for agy and claude' },
  { file: 'bin/feature/group/learn-model.ts', name: 'requestByteLimit', reason: 'test checks configured request limit and agy ceiling cap' },
  { file: 'bin/feature/group/report.ts', name: 'buildLearnReport', reason: 'pure report builder exported for direct unit testing' },
  { file: 'bin/feature/group/learn-model.ts', name: 'parseScanNdjson', reason: 'test checks strict NDJSON scan validation directly' },
  { file: 'bin/feature/group/learn-model.ts', name: 'parseSortResponse', reason: 'test checks strict JSON sort validation directly' },
  { file: 'bin/feature/group/learn-model.ts', name: 'LearnCli', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'AskInput', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'AskResult', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'MessageCli', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'MessageProvenance', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'EvidenceEntry', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'SortEventInput', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'SortRequest', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'SortCtx', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'SortResult', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'PriorDecisionTarget', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'ScanParsed', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'ScanParseResult', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn-model.ts', name: 'SortParseResult', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn.ts', name: 'LearnResult', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/setup/setup-pstack.ts', name: 'SetupCtx', reason: 'core domain type for callers and later phases' },
  { file: 'bin/feature/group/learn.ts', name: 'learnGroup', reason: 'test drives single-group learn flow directly' },
  { file: 'bin/feature/setup/setup-pstack.ts', name: 'orcaClaudeProfilesDir', reason: 'test checks ORCA_USER_DATA_PATH override' },
  { file: 'bin/feature/work/ledger.ts', name: 'formatLedgerLines', reason: 'test checks ledger column and empty-state formatting' },
  { file: 'bin/infra/config.ts', name: 'cfgDefault', reason: 'not used in its own file; kept next to config.ts entry() so tests read defaults.json through one owner' },
  { file: 'bin/infra/help.ts', name: 'CommandHelp', reason: 'bin/registry.ts JSDoc import types the COMMANDS descriptors' },
  { file: 'bin/infra/lock.ts', name: 'refreshLock', reason: 'tools/ask-gemini refreshes its lock heartbeat through it' },
  { file: 'bin/infra/secrets.ts', name: 'SECRET_PATTERNS', reason: 'test looks up individual regex patterns by label' },
];

const toPosix = (p: string) => p.split(sep).join('/');

const isTestHelper = (rel: string) =>
  rel.endsWith('.test.ts') ||
  rel.startsWith('bin/testkit/') ||
  rel === 'bin/testkit.ts' ||
  rel === 'bin/feature/setup/setup-helpers.ts' ||
  rel === 'adapters/opencode/harness.ts';

const isExportCheckExcluded = (rel: string) =>
  rel === 'bin/bank.ts' ||
  rel === 'bin/registry.ts' ||
  rel.startsWith('bin/cmd/');

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && (e.name.endsWith('.mjs') || e.name.endsWith('.js') || e.name.endsWith('.ts'))) out.push(full);
  }
  return out;
}

function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec);
  for (const cand of [base, `${base}.mjs`, `${base}.ts`, `${base}.js`, join(base, 'index.mjs'), join(base, 'index.ts'), join(base, 'index.js')]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

interface AstNode {
  type?: string;
  name?: string;
  properties?: AstNode[];
  elements?: Array<AstNode | null>;
  argument?: AstNode;
  left?: AstNode;
  source?: { value?: unknown };
  specifiers?: AstNode[];
  local?: { type?: string; name?: string; value?: unknown };
  exported?: { type?: string; name?: string; value?: unknown };
  declaration?: AstNode | null;
  declarations?: AstNode[];
  id?: { name?: string } | null;
  loc?: { start: { line: number } };
  [key: string]: unknown;
}

function extractPatNames(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  const n = node as AstNode;
  switch (n.type) {
    case 'Identifier':
      if (typeof n.name === 'string') out.push(n.name);
      break;
    case 'ObjectPattern':
      for (const p of n.properties ?? []) extractPatNames(p.type === 'RestElement' ? p.argument : p.value, out);
      break;
    case 'ArrayPattern':
      for (const e of n.elements ?? []) extractPatNames(e, out);
      break;
    case 'AssignmentPattern':
      extractPatNames(n.left, out);
      break;
    case 'RestElement':
      extractPatNames(n.argument, out);
      break;
  }
}

function walkAst(node: unknown, fn: (node: AstNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const n = node as AstNode;
  fn(n);
  for (const k of Object.keys(n)) {
    if (k === 'parent' || k === 'loc' || k === 'range') continue;
    const v = n[k];
    if (Array.isArray(v)) {
      for (const c of v as unknown[]) {
        if (c && typeof c === 'object' && typeof (c as AstNode).type === 'string') walkAst(c, fn);
      }
    } else if (v && typeof v === 'object' && typeof (v as AstNode).type === 'string') {
      walkAst(v, fn);
    }
  }
}

function analyzeModule(file: string, rel: string): { imports: Array<{ spec: string; names: string[]; line: number }>; exports: string[]; processExits: number[] } {
  if (rel.startsWith('plugin/ui/')) return { imports: [], exports: [], processExits: [] };
  const code = readFileSync(file, 'utf8');
  const { ast } = parseForESLint(code, {
    requireConfigFile: false,
    babelOptions: { presets: ['@babel/preset-typescript'] },
    sourceType: 'module',
    loc: true,
  });
  const imports: Array<{ spec: string; names: string[]; line: number }> = [];
  const exports: string[] = [];
  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      const spec = stmt.source.value;
      const names: string[] = [];
      for (const s of stmt.specifiers) {
        if (s.type === 'ImportDefaultSpecifier') names.push('default');
        else if (s.type === 'ImportNamespaceSpecifier') names.push('*');
        else if (s.type === 'ImportSpecifier') names.push(s.imported.type === 'Identifier' ? s.imported.name : s.imported.value);
      }
      imports.push({ spec, names, line: stmt.loc.start.line });
    } else if (stmt.type === 'ExportAllDeclaration') {
      const spec = stmt.source.value;
      imports.push({ spec, names: ['*'], line: stmt.loc.start.line });
      if (stmt.exported) exports.push(stmt.exported.type === 'Identifier' ? stmt.exported.name : stmt.exported.value);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.source) {
        const spec = stmt.source.value;
        const names = stmt.specifiers.map((s: AstNode) => s.local?.type === 'Identifier' ? String(s.local.name ?? '') : String(s.local?.value ?? ''));
        imports.push({ spec, names, line: stmt.loc.start.line });
      }
      if (stmt.declaration) {
        const d = stmt.declaration;
        if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration' || d.type === 'TSInterfaceDeclaration' || d.type === 'TSTypeAliasDeclaration') && d.id) exports.push(d.id.name);
        else if (d.type === 'VariableDeclaration') {
          for (const decl of d.declarations) extractPatNames(decl.id, exports);
        }
      }
      for (const s of stmt.specifiers) {
        exports.push(s.exported.type === 'Identifier' ? s.exported.name : s.exported.value);
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      exports.push('default');
    }
  }
  const processExits: number[] = [];
  walkAst(ast, node => {
    if (node.type === 'ImportExpression' && node.source?.value && typeof node.source === 'object' && typeof node.source.value === 'string') {
      imports.push({ spec: node.source.value, names: ['*'], line: node.loc?.start.line ?? 0 });
    }
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      (node.object as AstNode | undefined)?.type === 'Identifier' &&
      (node.object as AstNode | undefined)?.name === 'process' &&
      (node.property as AstNode | undefined)?.type === 'Identifier' &&
      (node.property as AstNode | undefined)?.name === 'exit'
    ) {
      processExits.push(node.loc?.start.line ?? 0);
    }
  });
  return { imports, exports, processExits };
}

function layerRank(rel: string): { rank: number; name: string } | null {
  if (rel === 'bin/bank.ts' || rel === 'bin/registry.ts' || rel.startsWith('bin/cmd/')) return { rank: 0, name: 'cmd' };
  if (rel.startsWith('bin/feature/')) return { rank: 1, name: 'feature' };
  if (rel.startsWith('bin/entity/')) return { rank: 2, name: 'entity' };
  if (rel.startsWith('bin/infra/')) return { rank: 3, name: 'infra' };
  return null;
}

function featureDomain(rel: string): string | null {
  const m = /^bin\/feature\/([^/]+)\//.exec(rel);
  return m ? m[1] : null;
}

function isAllowedCrossDomain(fromRel: string, toRel: string): boolean {
  const fromDomain = featureDomain(fromRel);
  const toDomain = featureDomain(toRel);
  if (!fromDomain || !toDomain || fromDomain === toDomain) return true;
  if (fromRel === 'bin/feature/bank/check.ts' && toDomain === 'guard') return true;
  if (fromRel === 'bin/feature/bank/check.ts' && toDomain === 'session') return true;
  if (fromDomain === 'setup' && toRel === 'bin/feature/bank/check.ts') return true;
  return false;
}

function findCycles(graph: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();
  const state = new Map<string, number>();
  const stack: string[] = [];
  const indexInStack = new Map<string, number>();

  const dfs = (node: string): void => {
    state.set(node, 1);
    indexInStack.set(node, stack.length);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 0) {
        dfs(next);
      } else if (s === 1) {
        const start = indexInStack.get(next);
        const loop = stack.slice(start);
        const key = [...loop].sort().join('\0');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push([...loop, next]);
        }
      }
    }
    stack.pop();
    indexInStack.delete(node);
    state.set(node, 2);
  };

  for (const node of [...graph.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

export function checkLayers(rootDir: string, { allowlist = EXPORT_ALLOWLIST }: { allowlist?: Array<{ file: string; name: string; reason: string }> } = {}) {
  const violations: string[] = [];
  const binDir = join(rootDir, 'bin');

  if (existsSync(binDir)) {
    for (const e of readdirSync(binDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !ALLOWED_BIN_DIRS.has(e.name)) {
        violations.push(`folder outside allowed layers: bin/${e.name}/`);
      } else if (e.isFile() && !isTestHelper(`bin/${e.name}`) && !ALLOWED_BIN_ROOT_FILES.has(e.name)) {
        violations.push(`production file directly in bin/: bin/${e.name}`);
      }
    }
  }

  const allowedExports = new Map<string, string>();
  for (const entry of allowlist) {
    if (!entry || typeof entry.file !== 'string' || typeof entry.name !== 'string' || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      violations.push(`allowlist entry missing non-empty reason: ${entry?.file ?? '?'}::${entry?.name ?? '?'}`);
      continue;
    }
    allowedExports.set(`${entry.file}::${entry.name}`, entry.reason);
  }

  const allFiles = SCAN_DIRS.flatMap(d => walk(join(rootDir, d)));
  const parsed = new Map<string, ReturnType<typeof analyzeModule>>();
  const prodUsed = new Map<string, Set<string>>();
  const testUsed = new Map<string, Set<string>>();
  const addUse = (map: Map<string, Set<string>>, targetRel: string, name: string): void => {
    const set = map.get(targetRel);
    if (set) set.add(name);
    else map.set(targetRel, new Set([name]));
  };

  for (const file of allFiles) {
    const rel = toPosix(relative(rootDir, file));
    const info = analyzeModule(file, rel);
    parsed.set(rel, info);
    const targetMap = isTestHelper(rel) || rel.startsWith('tools/') ? testUsed : prodUsed;
    for (const imp of info.imports) {
      const resolved = resolveImport(file, imp.spec);
      if (!resolved) continue;
      const targetRel = toPosix(relative(rootDir, resolved));
      if (imp.names.length === 0) addUse(targetMap, targetRel, '*');
      for (const n of imp.names) addUse(targetMap, targetRel, n);
    }
  }

  const prodBin = [...parsed.keys()].filter(r => r.startsWith('bin/') && !isTestHelper(r)).sort();
  const graph = new Map<string, string[]>();

  for (const rel of prodBin) {
    const info = parsed.get(rel);
    if (!info) continue;
    const full = join(rootDir, rel);
    const fromLayer = layerRank(rel);
    const edges: string[] = [];
    for (const imp of info.imports) {
      const resolved = resolveImport(full, imp.spec);
      if (!resolved) continue;
      const targetRel = toPosix(relative(rootDir, resolved));
      if (targetRel.startsWith('tools/') || targetRel.startsWith('plugin/') || targetRel.startsWith('guards/')) {
        violations.push(`${rel}:${imp.line}: forbidden import from ${targetRel}`);
      }
      const toLayer = layerRank(targetRel);
      if (fromLayer && toLayer && fromLayer.rank > toLayer.rank) {
        violations.push(`${rel}:${imp.line}: upward import ${fromLayer.name} -> ${toLayer.name} (${targetRel})`);
      }
      if (!isAllowedCrossDomain(rel, targetRel)) {
        violations.push(`${rel}:${imp.line}: disallowed cross-domain feature import (${rel} -> ${targetRel})`);
      }
      if (targetRel.startsWith('bin/') && !isTestHelper(targetRel)) {
        edges.push(targetRel);
      }
    }
    if (rel !== 'bin/bank.ts') {
      for (const line of info.processExits) {
        violations.push(`${rel}:${line}: forbidden process.exit outside bin/bank.ts`);
      }
    }
    graph.set(rel, [...new Set(edges)].sort());
  }

  for (const cycle of findCycles(graph)) {
    violations.push(`import cycle: ${cycle.join(' -> ')}`);
  }

  for (const rel of prodBin) {
    if (isExportCheckExcluded(rel)) continue;
    const info = parsed.get(rel);
    if (!info) continue;
    const pSet = prodUsed.get(rel) ?? new Set<string>();
    const tSet = testUsed.get(rel) ?? new Set<string>();
    for (const name of info.exports) {
      if (pSet.has('*') || pSet.has(name)) continue;
      if (allowedExports.has(`${rel}::${name}`)) continue;
      if (tSet.has('*') || tSet.has(name)) {
        violations.push(`${rel}: export '${name}' is used only by tests or tools`);
      } else {
        violations.push(`${rel}: export '${name}' is not used by any file`);
      }
    }
  }

  for (const [key] of allowedExports) {
    const sepIdx = key.indexOf('::');
    const file = key.slice(0, sepIdx);
    const name = key.slice(sepIdx + 2);
    if (!parsed.has(file) || !file.startsWith('bin/') || isTestHelper(file) || isExportCheckExcluded(file)) {
      violations.push(`stale allowlist entry (missing or non-checked file): ${key}`);
      continue;
    }
    const info = parsed.get(file);
    if (!info || !info.exports.includes(name)) {
      violations.push(`stale allowlist entry (missing export): ${key}`);
      continue;
    }
    const pSet = prodUsed.get(file) ?? new Set<string>();
    if (pSet.has('*') || pSet.has(name)) {
      violations.push(`stale allowlist entry (used by production code): ${key}`);
    }
  }

  return violations;
}

function makeFixture(t: import('node:test').TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'selene-layers-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('layers: clean minimal repo passes and allows cmd -> infra', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { helper } from '../infra/util.mjs';\nimport { go } from '../feature/app/main.mjs';\nexport const cmd = () => go(helper());\n",
    'bin/feature/app/main.mjs': "import { item } from '../../entity/item.mjs';\nexport const go = x => item(x);\n",
    'bin/entity/item.mjs': "import { helper } from '../infra/util.mjs';\nexport const item = x => helper(x);\n",
    'bin/infra/util.mjs': 'export const helper = x => x;\n',
  });
  assert.deepEqual(checkLayers(dir, { allowlist: [] }), []);
});

test('layers: detects upward imports across layer ranks', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': 'export const c = 1;\n',
    'bin/feature/app/main.mjs': "import { c } from '../../cmd/run.mjs';\nexport const f = () => c;\n",
    'bin/entity/item.mjs': "import { f } from '../feature/app/main.mjs';\nexport const e = () => f;\n",
    'bin/infra/util.mjs': "import { e } from '../entity/item.mjs';\nexport const i = () => e;\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.ok(v.some(s => s.includes('upward import feature -> cmd')), v.join('\n'));
  assert.ok(v.some(s => s.includes('upward import entity -> feature')), v.join('\n'));
  assert.ok(v.some(s => s.includes('upward import infra -> entity')), v.join('\n'));
});

test('layers: detects import cycles including dynamic imports', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { a } from '../entity/a.mjs';\nexport const run = () => a();\n",
    'bin/entity/a.mjs': "import { b } from './b.mjs';\nexport const a = () => b();\n",
    'bin/entity/b.mjs': "export const b = () => import('./a.mjs');\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.ok(v.some(s => s.startsWith('import cycle:') && s.includes('bin/entity/a.mjs') && s.includes('bin/entity/b.mjs')), v.join('\n'));
});

test('layers: rejects folders in bin/ outside allowed layers', t => {
  const dir = makeFixture(t, {
    'bin/misc/x.mjs': 'export const x = 1;\n',
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.ok(v.some(s => s.includes('bin/misc/')), v.join('\n'));
});

test('layers: rejects imports from tools/ or plugin/ inside bin/', t => {
  const dir = makeFixture(t, {
    'tools/helper.mjs': 'export const t = 1;\n',
    'plugin/worker.mjs': 'export const p = 1;\n',
    'bin/cmd/run.mjs': "import { t } from '../../tools/helper.mjs';\nimport { p } from '../../plugin/worker.mjs';\nexport const r = () => [t, p];\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.ok(v.some(s => s.includes('forbidden import from tools/helper.mjs')), v.join('\n'));
  assert.ok(v.some(s => s.includes('forbidden import from plugin/worker.mjs')), v.join('\n'));
});

test('layers: rejects imports from guards/ inside bin/', t => {
  const dir = makeFixture(t, {
    'guards/global/g/check.ts': 'export default () => true;\n',
    'bin/cmd/run.mjs': "import check from '../../guards/global/g/check.ts';\nexport const r = () => check();\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, ['bin/cmd/run.mjs:1: forbidden import from guards/global/g/check.ts']);
});

test('layers: scans .ts modules and resolves .ts and extensionless imports to .ts files', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { util } from '../infra/util.ts';\nimport { app } from '../feature/app/main.ts';\nexport const r = () => app(util());\n",
    'bin/feature/app/main.ts': "import { item } from '../../entity/item';\nexport const app = (x: number): number => item(x);\n",
    'bin/entity/item.ts': "import { util } from '../infra/util';\nexport const item = (x: number): number => util() + x;\n",
    'bin/infra/util.ts': 'export const util = (): number => 1;\n',
  });
  assert.deepEqual(checkLayers(dir, { allowlist: [] }), []);
});

test('layers: .ts modules get export checks', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { used } from '../entity/m.ts';\nexport const r = () => used();\n",
    'bin/entity/m.ts': 'export const used = (): number => 1;\nexport const dead = 2;\n',
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, ["bin/entity/m.ts: export 'dead' is not used by any file"]);
});

test('layers: .ts unused exported interfaces and type aliases are flagged while used ones are not', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { r } from '../feature/app/main.ts';\nexport const run = () => r();\n",
    'bin/feature/app/main.ts': "import type { UsedIface, UsedAlias } from '../../entity/m';\nexport const r = (): UsedIface => ({ a: 1 as UsedAlias });\n",
    'bin/entity/m.ts': 'export interface UsedIface { a: number }\nexport type UsedAlias = number;\nexport interface DeadIface { b: number }\nexport type DeadAlias = string;\n',
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, [
    "bin/entity/m.ts: export 'DeadIface' is not used by any file",
    "bin/entity/m.ts: export 'DeadAlias' is not used by any file",
  ]);
});

test('layers: .test.ts files are test helpers, not production modules', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { used } from '../entity/m.mjs';\nexport const r = () => used();\n",
    'bin/entity/m.mjs': 'export const used = () => 1;\nexport const testOnly = () => 2;\n',
    'bin/entity/m.test.ts': "import { testOnly } from './m.mjs';\nconst check: () => number = () => testOnly();\ncheck();\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, ["bin/entity/m.mjs: export 'testOnly' is used only by tests or tools"]);
});

test('layers: enforces allowed cross-domain feature/ edges only', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { check } from '../feature/bank/check.ts';\nimport { setup } from '../feature/setup/install.mjs';\nimport { bad } from '../feature/group/mod.mjs';\nexport const r = () => [check, setup, bad];\n",
    'bin/feature/guard/g.mjs': 'export const g = 1;\n',
    'bin/feature/session/s.mjs': 'export const s = 1;\n',
    'bin/feature/bank/check.ts': "import { g } from '../guard/g.mjs';\nimport { s } from '../session/s.mjs';\nexport const check = () => [g, s];\n",
    'bin/feature/setup/install.mjs': "import { check } from '../bank/check.ts';\nexport const setup = () => check;\n",
    'bin/feature/group/mod.mjs': "import { s } from '../session/s.mjs';\nexport const bad = () => s;\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, [
    'bin/feature/group/mod.mjs:1: disallowed cross-domain feature import (bin/feature/group/mod.mjs -> bin/feature/session/s.mjs)',
  ]);
});

test('layers: flags test-only and unused exports unless allowlisted with non-empty reason', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { used } from '../entity/m.mjs';\nexport const r = () => used();\n",
    'bin/entity/m.mjs': 'export const used = () => 1;\nexport const testOnly = () => 2;\nexport const dead = () => 3;\n',
    'bin/entity/m.test.ts': "import { testOnly } from './m.mjs';\ntestOnly();\n",
  });
  const v1 = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v1, [
    "bin/entity/m.mjs: export 'testOnly' is used only by tests or tools",
    "bin/entity/m.mjs: export 'dead' is not used by any file",
  ]);
  const v2 = checkLayers(dir, {
    allowlist: [
      { file: 'bin/entity/m.mjs', name: 'testOnly', reason: 'tested directly' },
      { file: 'bin/entity/m.mjs', name: 'dead', reason: '   ' },
    ],
  });
  assert.ok(v2.some(s => s.includes('allowlist entry missing non-empty reason: bin/entity/m.mjs::dead')), v2.join('\n'));
  assert.ok(!v2.some(s => s.includes("export 'testOnly'")), v2.join('\n'));
});

test('layers: flags a bin export imported only by a tools/ file', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { used } from '../entity/m.mjs';\nexport const r = () => used();\n",
    'bin/entity/m.mjs': 'export const used = () => 1;\nexport const toolOnly = () => 2;\n',
    'tools/bench.mjs': "import { toolOnly } from '../bin/entity/m.mjs';\ntoolOnly();\n",
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.deepEqual(v, [
    "bin/entity/m.mjs: export 'toolOnly' is used only by tests or tools",
  ]);
});

test('layers: rejects loose production files directly in bin/ while allowing bank.ts, registry.ts, and testkit.ts', t => {
  const dir = makeFixture(t, {
    'bin/bank.ts': "import { x } from './extra.ts';\nexport const b = () => x;\n",
    'bin/registry.ts': 'export const r = 1;\n',
    'bin/testkit.ts': 'export const tk = 1;\n',
    'bin/extra.ts': 'export const x = 1;\n',
  });
  assert.deepEqual(checkLayers(dir, { allowlist: [] }), [
    'production file directly in bin/: bin/extra.ts',
  ]);
});

test('layers: rejects stale allowlist entries for missing file, missing export, or production-used export', t => {
  const dir = makeFixture(t, {
    'bin/cmd/run.mjs': "import { used } from '../entity/m.mjs';\nexport const r = () => used();\n",
    'bin/entity/m.mjs': 'export const used = () => 1;\n',
  });
  const v = checkLayers(dir, {
    allowlist: [
      { file: 'bin/entity/gone.mjs', name: 'nothing', reason: 'missing file' },
      { file: 'bin/entity/m.mjs', name: 'absent', reason: 'missing export' },
      { file: 'bin/entity/m.mjs', name: 'used', reason: 'now used by prod' },
    ],
  });
  assert.deepEqual(v, [
    'stale allowlist entry (missing or non-checked file): bin/entity/gone.mjs::nothing',
    'stale allowlist entry (missing export): bin/entity/m.mjs::absent',
    'stale allowlist entry (used by production code): bin/entity/m.mjs::used',
  ]);
});

test('layers: bans process.exit in production bin/ files except bin/bank.ts and stringified RUNNER', t => {
  const dir = makeFixture(t, {
    'bin/bank.ts': "import { r } from './cmd/ok.ts';\nexport const main = () => { if (r()) process.exit(0); };\n",
    'bin/cmd/ok.ts': 'export const r = () => true;\n',
    'bin/cmd/bad.ts': 'export const bad = () => process.exit(1);\n',
    'bin/feature/guard/guard-check.ts': 'export const RUNNER = `process.exit(0);`;\nexport const outside = () => process.exit(2);\n',
  });
  const v = checkLayers(dir, { allowlist: [] });
  assert.ok(v.some(s => s === 'bin/cmd/bad.ts:1: forbidden process.exit outside bin/bank.ts'), v.join('\n'));
  assert.ok(v.some(s => s === 'bin/feature/guard/guard-check.ts:2: forbidden process.exit outside bin/bank.ts'), v.join('\n'));
  assert.ok(!v.some(s => s.includes('bin/bank.ts:')), v.join('\n'));
});

test('layers: current repository satisfies all layer and export rules', () => {
  assert.deepEqual(checkLayers(ROOT), []);
});
