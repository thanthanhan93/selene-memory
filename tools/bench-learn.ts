// Tool: Benchmark learn queries and views on a synthetic one-year bank. Run: node tools/bench-learn.ts. Used by: owner.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';

const RUNS = 15;
const DAYS = 365;
const GROUPS = ['alpha', 'beta', 'gamma'];
const TARGETS = [
  { group: 'alpha', target: 'groups/alpha/guide.md' },
  { group: 'beta', target: 'groups/beta/guide.md' },
  { group: 'gamma', target: 'groups/gamma/guide.md' },
  { group: '', target: 'me.md' },
];

const bank = mkdtempSync(join(tmpdir(), 'sm33-bench-learn-'));
process.env.MEMORY_BANK = bank;

const { readLearnIndex } = await import('../bin/entity/learn-proposals.ts');
const { learnDays, learnDay, learnFile, learnSearch } = await import('../plugin/lib/learn.ts');
const { resetLearnGitCache } = await import('../plugin/lib/learn-git.ts');

function put(rel: string, text: string) {
  const file = join(bank, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function gitExec(...args: string[]) {
  return execFileSync('git', args, { cwd: bank, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function dayIso(offsetFromStart: number) {
  const d = new Date(Date.UTC(2025, 11, 26 + offsetFromStart));
  return d.toISOString().slice(0, 10);
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function measure<T>(fn: () => T, { before }: { before?: (i: number) => void } = {}): { ms: number; result: T } {
  const times: number[] = [];
  const results: T[] = [];
  for (let i = 0; i < RUNS; i++) {
    if (before) before(i);
    const t0 = performance.now();
    results.push(fn());
    times.push(performance.now() - t0);
  }
  return { ms: median(times), result: results[results.length - 1] };
}

interface DomEl {
  id: string;
  innerHTML: string;
  value: string;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  scrollTop: number;
  scrollLeft: number;
  dataset: Record<string, unknown>;
  classList: {
    _s: Set<string>;
    add(c: string): void;
    remove(c: string): void;
    toggle(c: string, f?: boolean): void;
    contains(c: string): boolean;
  };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector(): null;
  [key: string]: unknown;
}

interface UiBank {
  setTab(tab: string): void;
  setLearnData(data: unknown): void;
  sidebarHtml(): string;
  learnDayHtml(data: unknown): unknown;
}

interface BenchWindow {
  orca: { plugin: { request: () => Promise<unknown>; on(): void }; storage: { get: () => Promise<unknown>; set: () => Promise<void>; onDidChange(): void } };
  setTimeout: () => number;
  clearTimeout: () => void;
  Bank?: UiBank;
}

function makeDom() {
  const els = new Map<string, DomEl>();
  const el = (id: string): DomEl | undefined => {
    if (!els.has(id)) {
      els.set(id, {
        id,
        innerHTML: '',
        value: '',
        textContent: '',
        hidden: false,
        disabled: false,
        scrollTop: 0,
        scrollLeft: 0,
        dataset: {},
        classList: {
          _s: new Set<string>(),
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          toggle(c, f) {
            if (f === undefined) {
              if (this._s.has(c)) this._s.delete(c);
              else this._s.add(c);
            } else if (f) this._s.add(c);
            else this._s.delete(c);
          },
          contains(c) { return this._s.has(c); },
        },
        setAttribute(k, v) { this[k] = v; },
        addEventListener() {},
        focus() {},
        querySelector: () => null,
      });
    }
    return els.get(id);
  };
  return {
    title: '',
    activeElement: null,
    documentElement: { dataset: {}, toggleAttribute() {} },
    querySelector: (s: string) => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener() {},
  };
}

function loadSidebarVm() {
  const document = makeDom();
  const orca = {
    plugin: { request: async () => ({}), on() {} },
    storage: { get: async () => null, set: async () => {}, onDidChange() {} },
  };
  const window: BenchWindow = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`../plugin/ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const Bank = window.Bank;
  if (!Bank) throw new Error('sidebar ui did not define Bank');
  return Bank;
}

function loadLearnReaderVm() {
  const document = makeDom();
  const orca = {
    plugin: { request: async () => ({}), on() {} },
    storage: { get: async () => null, set: async () => {}, onDidChange() {} },
  };
  const window: BenchWindow = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'learn-reader.js']) {
    vm.runInContext(readFileSync(new URL(`../plugin/ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const Bank = window.Bank;
  if (!Bank) throw new Error('learn reader ui did not define Bank');
  return Bank;
}

function seedSyntheticBank() {
  for (const g of GROUPS) {
    put(`groups/${g}/group.json`, JSON.stringify({ repos: [], bots: [] }));
    put(`groups/${g}/guide.md`, `# ${g} guide\n\n- Initial rule for ${g}\n`);
  }
  put('me.md', '# Me\n\n- Initial personal preference\n');

  gitExec('init', '-q');
  gitExec('config', 'user.email', 'bench@example.com');
  gitExec('config', 'user.name', 'Bench Runner');
  gitExec('add', 'me.md', 'groups');
  gitExec('commit', '-q', '-m', 'init guides');

  put('groups/alpha/guide.md', '# alpha guide\n\n- Initial rule for alpha\n- Keep handlers thin and typed\n');
  gitExec('add', 'groups/alpha/guide.md');
  gitExec('commit', '-q', '-m', 'update alpha guide');

  put('groups/beta/guide.md', '# beta guide\n\n- Initial rule for beta\n- Validate inputs at boundaries\n');
  put('me.md', '# Me\n\n- Initial personal preference\n- Prefer concise summaries\n');
  gitExec('add', 'groups/beta/guide.md', 'me.md');
  gitExec('commit', '-q', '-m', 'update beta guide and me.md');

  put('groups/alpha/guide.md', '# alpha guide\n\n- Initial rule for alpha\n- Keep handlers thin and typed\n- Prefer explicit error messages\n');
  gitExec('add', 'groups/alpha/guide.md');
  gitExec('commit', '-q', '-m', 'refine alpha guide');

  let totalLines = 0;
  let busyDay = '';
  for (let d = 0; d < DAYS; d++) {
    const day = dayIso(d);
    const count = d === DAYS - 1 ? 24 : 10 + (d % 15);
    if (d === DAYS - 1) busyDay = day;
    const rows = [];
    for (let n = 1; n <= count; n++) {
      const slot = TARGETS[(d + n) % TARGETS.length];
      const status = n <= 3 ? 'waiting' : n % 4 === 0 ? 'rejected' : 'accepted';
      const op = n % 5 === 0 ? 'edit' : 'add';
      const marker = (d * count + n) % 9 === 0 ? 'benchmark-needle' : 'workflow-check';
      const ruleText = `- Rule ${day}#${n}: apply ${marker} in ${slot.group || 'personal'} tasks.`;
      const entry = {
        day,
        number: n,
        op,
        title: `${op} rule ${n} (${slot.group || 'me'})`,
        situation: `Observed pattern during ${marker} run on ${day}.`,
        rule: ruleText,
        reason: `Reduces repeated drift in ${slot.target}.`,
        recommendation: status === 'rejected' ? 'reject' : 'accept',
        decision: status === 'waiting'
          ? { status: 'waiting' }
          : { status, at: `${day}T12:00:00.000Z` },
        targets: [
          {
            group: slot.group,
            target: slot.target,
            ...(op === 'edit' ? { before: `- Older rule ${day}#${n}` } : {}),
            text: ruleText,
            ownerWords: `owner note for ${marker} ${n}`,
          },
        ],
      };
      rows.push(JSON.stringify(entry));
      totalLines += 1;
    }
    put(`groups/learn/${day}.jsonl`, `${rows.join('\n')}\n`);
  }

  return { busyDay, totalLines };
}

function byteLen(value: unknown) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

try {
  const { busyDay, totalLines } = seedSyntheticBank();
  const tIdx = performance.now();
  readLearnIndex({ bank });
  const indexMs = performance.now() - tIdx;

  const coldDays = measure(() => learnDays({}, { bank }), { before: () => resetLearnGitCache() });
  const cachedRev = coldDays.result.rev;
  const pollDays = measure(() => learnDays({ rev: cachedRev }, { bank }));
  const singleDay = measure(() => learnDay({ day: busyDay }, { bank }));
  const singleFile = measure(() => learnFile({ target: 'groups/alpha/guide.md', offset: 0, limit: 20 }, { bank }));
  const search = measure(() => learnSearch({ q: 'benchmark-needle' }, { bank }));

  const sidebar = loadSidebarVm();
  sidebar.setTab('learn');
  sidebar.setLearnData(coldDays.result);
  const sidebarHtml = measure(() => sidebar.sidebarHtml());

  const reader = loadLearnReaderVm();
  const learnDayHtml = measure(() => reader.learnDayHtml(singleDay.result));

  const rows: [string, number, number][] = [
    ['learnDays (cold, first load)', coldDays.ms, byteLen(coldDays.result)],
    ['learnDays (cached rev, poll)', pollDays.ms, byteLen(pollDays.result)],
    ['learnDay (24-line day)', singleDay.ms, byteLen(singleDay.result)],
    ['learnFile (alpha/guide.md + git)', singleFile.ms, byteLen(singleFile.result)],
    ['learnSearch (365 days)', search.ms, byteLen(search.result)],
    ['sidebarHtml (VM, 365 days)', sidebarHtml.ms, byteLen(sidebarHtml.result)],
    ['learnDayHtml (VM, 24-line day)', learnDayHtml.ms, byteLen(learnDayHtml.result)],
  ];

  console.log(`Synthetic bank: ${DAYS} days, ${totalLines} proposal lines (first readLearnIndex built the index in ${indexMs.toFixed(2)} ms)`);
  console.log('');
  console.log('| Operation | Median (ms) | Payload (bytes) |');
  console.log('| --- | ---: | ---: |');
  for (const [label, ms, bytes] of rows) {
    console.log(`| ${label} | ${ms.toFixed(2)} | ${bytes} |`);
  }
} finally {
  resetLearnGitCache();
  rmSync(bank, { recursive: true, force: true });
}
