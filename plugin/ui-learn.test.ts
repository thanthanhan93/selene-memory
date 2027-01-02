import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { tmp } from '../bin/testkit.ts';
import { fakeOrca } from './testkit.ts';
import activate, { deactivate } from './worker.ts';
import { learnDay, learnDays, learnFile } from './lib/learn.ts';
import type { LearnMessage } from '../bin/feature/group/learn-model.ts';

const { storeEvidence } = await import('../bin/entity/owner-events.ts');
const { recordProposalsWithRefs } = await import('../bin/entity/learn-proposals.ts');
const { applyDecisionsBatch } = await import('../bin/entity/learn-decisions.ts');
const { applyPoints, loadFiles } = await import('../bin/feature/group/learn-apply.ts');

type JsonObject = Record<string, unknown>;
type RequestImpl = (name: string, input: JsonObject) => unknown;

interface UiEl {
  id?: string;
  innerHTML: string;
  value: string;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  scrollTop: number;
  scrollLeft: number;
  dataset: Record<string, string>;
  classList: { _s: Set<string>; add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void; contains(c: string): boolean };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector(): null;
  [key: string]: unknown;
}
interface FakeEvent {
  target: {
    id?: string;
    value?: string;
    selectionStart?: number;
    closest?: (selector?: string) => { dataset?: Record<string, string>; matches?: () => boolean } | null;
  };
}
type FakeListener = (event: FakeEvent) => void;

function makeDom() {
  const els = new Map<string, UiEl>();
  const active: { current: any } = { current: null };
  const body = { id: 'body', dataset: {}, innerHTML: '', focus() { active.current = body; } };
  const el = (id: string): UiEl => {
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
          toggle(c, f) { if (f === undefined) { if (this._s.has(c)) this._s.delete(c); else this._s.add(c); } else if (f) this._s.add(c); else this._s.delete(c); },
          contains(c) { return this._s.has(c); },
        },
        setAttribute(k, v) { this[k] = v; },
        addEventListener() {},
        focus() { active.current = this; },
        querySelector: () => null,
      });
    }
    return els.get(id)!;
  };
  const back = { disabled: true, dataset: { nav: 'back' } };
  const fwd = { disabled: true, dataset: { nav: 'forward' } };
  const listenerMap = new Map<string, FakeListener[]>();
  const listeners = {
    get: (type: string): FakeListener[] => listenerMap.get(type) ?? [],
    add: (type: string, fn: FakeListener) => {
      if (!listenerMap.has(type)) listenerMap.set(type, []);
      listenerMap.get(type)?.push(fn);
    },
  };
  active.current = body;
  const document = {
    title: '',
    body,
    get activeElement() { return active.current; },
    set activeElement(v) { active.current = v; },
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s === '[data-nav="back"]' ? back : s === '[data-nav="forward"]' ? fwd : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: FakeListener) => { listeners.add(type, fn); },
  };
  return { document, el, back, fwd, listeners };
}

interface FocusChild {
  tag: string;
  id: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  disabled: boolean;
  textContent: string;
  setAttribute(k: string, v: unknown): void;
  focus(): void;
  closest(selector: string): FocusChild | null;
  matches(selector?: string): boolean;
}

function childMatches(sel: string, child: FocusChild): boolean {
  const matchesOne = (one: string): boolean => {
    const parts = one.trim().split(/\s+/);
    let rest = parts[parts.length - 1] ?? '';
    if (!rest) return false;
    const classes = (child.attrs.class || '').split(/\s+/);
    const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
    if (tag) {
      if (tag[1].toLowerCase() !== child.tag) return false;
      rest = rest.slice(tag[0].length);
    }
    while (rest.length) {
      const id = /^#([\w-]+)/.exec(rest);
      if (id) {
        if (child.id !== id[1]) return false;
        rest = rest.slice(id[0].length);
        continue;
      }
      const cls = /^\.([\w-]+)/.exec(rest);
      if (cls) {
        if (!classes.includes(cls[1])) return false;
        rest = rest.slice(cls[0].length);
        continue;
      }
      const attr = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest);
      if (attr) {
        if (attr[2] === undefined) { if (!(attr[1] in child.attrs)) return false; }
        else if (child.attrs[attr[1]] !== attr[2]) return false;
        rest = rest.slice(attr[0].length);
        continue;
      }
      return false;
    }
    return true;
  };
  return sel.split(',').some(matchesOne);
}

function focusChildrenOf(html: string, setActive: (child: FocusChild) => void): FocusChild[] {
  const out: FocusChild[] = [];
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    if (!Object.keys(attrs).length) continue;
    const dataset: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = v;
    }
    const child: FocusChild = {
      tag: m[1].toLowerCase(),
      id: attrs.id || '',
      dataset,
      attrs,
      disabled: 'disabled' in attrs,
      textContent: '',
      setAttribute(k: string, v: unknown) { attrs[k] = String(v); },
      focus() { setActive(child); },
      closest(sel: string) { return childMatches(sel, child) ? child : null; },
      matches(sel?: string) { return childMatches(sel ?? '', child); },
    };
    out.push(child);
  }
  return out;
}

function focusableMain(el: (id: string) => UiEl, document: any) {
  let html = '';
  let cache: FocusChild[] = [];
  const main = el('#rmain') as any;
  let value = main.innerHTML;
  Object.defineProperty(main, 'innerHTML', {
    get() { return value; },
    set(v: string) {
      value = String(v);
      if (document.activeElement !== main) document.activeElement = document.body;
    },
    configurable: true,
  });
  const parse = (): FocusChild[] => {
    if (main.innerHTML !== html) {
      html = main.innerHTML;
      cache = focusChildrenOf(html, child => { document.activeElement = child; });
    }
    return cache;
  };
  main.querySelector = (sel: string) => parse().find(c => childMatches(sel, c)) ?? null;
  main.querySelectorAll = (sel: string) => parse().filter(c => childMatches(sel, c));
  return (sel: string): FocusChild | null => parse().find(c => childMatches(sel, c)) ?? null;
}

function loadSidebar(requestImpl?: RequestImpl) {
  const { document, el, listeners } = makeDom();
  const pluginListeners = new Map<string, (payload: JsonObject) => void>();
  const storageData = new Map<string, unknown>();
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const orca = {
    plugin: {
      request: async (name: string, input: JsonObject) => {
        calls.push({ name, input });
        if (requestImpl) return requestImpl(name, input);
        if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
        if (name === 'learnDays') return { unchanged: false, rev: 'l1', pollMs: 60000, totalWaiting: 0, neverRun: true, days: [], files: [] };
        if (name === 'learnSearch') return { total: 0, results: [] };
        return {};
      },
      on: (ev: string, fn: (payload: JsonObject) => void) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => storageData.get(k) ?? null,
      set: async (k: string, v: unknown) => { storageData.set(k, v); },
      onDidChange: () => {},
    },
  };
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, el, listeners, pluginListeners, calls, storageData };
}

function loadReader(requestImpl?: RequestImpl) {
  const { document, el, back, fwd, listeners } = makeDom();
  const pluginListeners = new Map<string, (payload: JsonObject) => void>();
  const storageData = new Map<string, unknown>();
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const orca = {
    document: { get: async () => ({}) },
    plugin: {
      request: async (name: string, input: JsonObject) => {
        calls.push({ name, input });
        if (requestImpl) return requestImpl(name, input);
        if (name === 'files') return { files: [] };
        if (name === 'currentView') return null;
        if (name === 'currentFile') return { path: '' };
        return {};
      },
      on: (ev: string, fn: (payload: JsonObject) => void) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => storageData.get(k) ?? null,
      set: async (k: string, v: unknown) => { storageData.set(k, v); },
      onDidChange: () => {},
    },
  };
  let nextTimer = 1;
  const timers = new Map<number, () => void>();
  const window = {
    orca,
    setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  const flushTimers = () => {
    const fns = [...timers.values()];
    timers.clear();
    for (const fn of fns) fn();
  };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'learn-reader.js', 'reader.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, document, el, back, fwd, listeners, pluginListeners, calls, storageData, flushTimers };
}

const makeDay = (overrides: Record<string, unknown> = {}) => ({
  day: '2026-12-25',
  state: 'waiting',
  count: 2,
  waiting: 2,
  failed: 0,
  recommendedCount: 1,
  lines: [
    {
      day: '2026-12-25',
      number: 1,
      op: 'add',
      title: 'Quy tắc deploy',
      situation: 'Khi deploy staging',
      rule: 'Luôn kiểm tra healthcheck',
      reason: 'Tránh rollback muộn',
      recommendation: 'accept',
      decision: { status: 'waiting' },
      targets: [{ target: 'groups/alpha/howto/deploy.md', group: 'alpha', before: '', text: '- Kiểm tra healthcheck', ownerWords: 'nhớ check health' }],
    },
    {
      day: '2026-12-25',
      number: 2,
      op: 'replace',
      title: 'Bỏ bước cũ',
      situation: 'Khi dọn log',
      rule: 'Không xóa log prod',
      reason: 'Cần audit',
      recommendation: null,
      decision: { status: 'waiting' },
      targets: [{ target: 'me.md', group: '', before: '- Xóa log cũ', text: '- Giữ log 30 ngày', ownerWords: 'đừng xóa log' }],
    },
  ],
  unapproved: [],
  ...overrides,
});

const countButtons = (html: string, attr: string) => (html.match(new RegExp(attr, 'g')) || []).length;

function fireClick(listeners: { get(type: string): FakeListener[] }, event: FakeEvent) {
  for (const fn of listeners.get('click')) fn(event);
}

function cardSlice(html: string, key: string, nextKey?: string) {
  const start = html.indexOf(`data-learn-key="${key}"`);
  assert.ok(start >= 0, `card ${key} present`);
  const end = nextKey ? html.indexOf(`data-learn-key="${nextKey}"`) : -1;
  return html.slice(start, end > start ? end : html.length);
}

const makeGlobalLine = (number: number, targets: unknown[], extra: Record<string, unknown> = {}) => ({
  ...makeDay().lines[1],
  number,
  title: `Global ${number}`,
  targets,
  ...extra,
});

const makeScopedLine = (number: number, target: string, group: string, text: string, before = '') => ({
  ...makeDay().lines[0],
  number,
  title: `Scoped ${number}`,
  targets: [{ target, group, before, text }],
});

function makeDeferred() {
  let resolve: (value: any) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<any>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const makeWaitingDay = () => makeDay({
  day: '2026-12-26',
  count: 4,
  waiting: 4,
  recommendedCount: 0,
  lines: [
    { ...makeDay().lines[0], number: 1, title: 'Alpha one', targets: [{ target: 'groups/alpha/guide.md', group: 'alpha', before: '', text: '- A1' }] },
    { ...makeDay().lines[0], number: 2, title: 'Beta one', targets: [{ target: 'groups/beta/guide.md', group: 'beta', before: '', text: '- B1' }] },
    { ...makeDay().lines[0], number: 3, title: 'Alpha two', targets: [{ target: 'groups/alpha/guide.md', group: 'alpha', before: '', text: '- A2' }] },
    { ...makeDay().lines[1], number: 4, title: 'Chung one' },
  ],
});

test('sidebar Học tab shows badge when totalWaiting > 0 and hides at 0', async () => {
  const { B, el } = loadSidebar();
  await B.ready;
  B.setLearnData({ totalWaiting: 3, neverRun: false, days: [{ day: '2026-12-25', count: 3, waiting: 3, state: 'waiting' }], files: [] });
  B.setTab('learn');
  assert.equal(el('#lbdg').hidden, false);
  assert.equal(el('#lbdg').textContent, '3');

  B.setLearnData({ totalWaiting: 0, neverRun: false, days: [{ day: '2026-12-25', count: 1, waiting: 0, state: 'done' }], files: [] });
  B.render();
  assert.equal(el('#lbdg').hidden, true);
  assert.equal(el('#lbdg').textContent, '');
});

test('sidebar Học tab handles neverRun, 30-day cap with Xem thêm, no chưa duyệt in Theo ngày/Theo file, and XSS escaping', async () => {
  const days = Array.from({ length: 35 }, (_, i) => ({
    day: `2026-11-${String(35 - i).padStart(2, '0')}`,
    count: 2,
    waiting: i === 0 ? 1 : 0,
    unapprovedCount: i === 0 ? 3 : 0,
    state: i === 0 ? 'partly' : 'done',
  }));
  const { B, listeners } = loadSidebar();
  await B.ready;

  B.setTab('learn');
  B.setLearnData({ totalWaiting: 0, neverRun: true, days: [], files: [] });
  assert.ok(B.sidebarHtml().includes('Chưa có lần học nào.'));

  B.setLearnData({
    totalWaiting: 1,
    neverRun: false,
    days,
    files: [
      { target: 'groups/alpha/howto/<script>x</script>.md', count: 4, unapproved: 2 },
      { target: 'me.md', count: 1, unapproved: 0 },
    ],
  });
  B.render();
  const dayHtml = B.sidebarHtml();
  assert.equal(countButtons(dayHtml, 'data-learn-day='), 30);
  assert.ok(dayHtml.includes('Xem thêm (5)'));
  assert.equal(dayHtml.includes('chưa duyệt'), false);

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnMoreDays: '1' } }) } });
  assert.equal(countButtons(B.sidebarHtml(), 'data-learn-day='), 35);

  fireClick(listeners, { target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  const fileHtml = B.sidebarHtml();
  assert.equal(fileHtml.includes('chưa duyệt'), false);
  assert.equal(/<script>/i.test(fileHtml), false);
  assert.ok(fileHtml.includes('&lt;script&gt;x&lt;/script&gt;'));
});

test('sidebar Học tab searches via worker learnSearch and opens via openLearn', async () => {
  const { B, calls, listeners } = loadSidebar(async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
    if (name === 'learnDays') return { unchanged: false, rev: 'l1', pollMs: 60000, totalWaiting: 1, neverRun: false, days: [{ day: '2026-12-25', count: 1, waiting: 1, state: 'waiting' }], files: [{ target: 'groups/alpha/guide.md', count: 1, unapproved: 0 }] };
    if (name === 'learnSearch') {
      return {
        total: 1,
        results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: '<b>Hit</b>', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'check <img src=x>' }],
      };
    }
    return {};
  });
  await B.ready;
  B.setTab('learn');
  listeners.get('input')[0]({ target: { id: 'sq', value: 'health' } });
  B.setLearnResults({
    total: 1,
    results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: '<b>Hit</b>', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'check <img src=x>' }],
  });
  B.render();
  const html = B.sidebarHtml();
  assert.equal(/<b>Hit<\/b>|<img/i.test(html), false);
  assert.ok(html.includes('&lt;b&gt;Hit&lt;/b&gt;'));

  await B.refresh(true);
  assert.ok(calls.some(c => c.name === 'learnSearch' && c.input.q === 'health'));

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnDay: '2026-12-25' } }) } });
  assert.ok(calls.some(c => c.name === 'openLearn' && c.input.mode === 'day' && c.input.key === '2026-12-25'));
});

test('learn-reader day view renders all 6 states, enforces 2 actions on waiting and 0 on decided/failed, and escapes XSS', async () => {
  const { B } = loadReader();
  await B.ready;

  const neverHtml = B.learnDayHtml(null, { expanded: new Set(), busy: false, neverRun: true });
  assert.ok(neverHtml.includes('Chưa có lần học nào'));

  const emptyHtml = B.learnDayHtml(makeDay({ state: 'empty', count: 0, waiting: 0, recommendedCount: 0, lines: [] }), { expanded: new Set(), busy: false });
  assert.ok(emptyHtml.includes('Ngày này trống'));

  const emptyOutsideHtml = B.learnDayHtml(makeDay({
    state: 'empty',
    count: 0,
    waiting: 0,
    recommendedCount: 0,
    lines: [],
    unapproved: [{ target: 'groups/alpha/guide.md', sha: 'abcdef1234', shortSha: 'abcdef1', at: '2026-12-25T10:00:00Z', lines: [{ sign: '+', text: '- outside' }] }],
  }), { expanded: new Set(), busy: false });
  assert.ok(emptyOutsideHtml.includes('Sửa ngoài tab Học'));
  assert.equal(emptyOutsideHtml.includes('Thay đổi chưa duyệt'), false);
  assert.equal(emptyOutsideHtml.includes('Chưa duyệt'), false);

  const waitHtml = B.learnDayHtml(makeDay(), { expanded: new Set(), busy: false });
  assert.ok(waitHtml.includes('Làm theo gợi ý (1 nhận)'));
  assert.equal(countButtons(waitHtml, 'data-learn-decide="accepted"'), 2);
  assert.equal(countButtons(waitHtml, 'data-learn-decide="rejected"'), 2);
  assert.equal(/Hoàn lại|Xét lại|<input|<textarea/i.test(waitHtml), false);

  const retryData = makeDay({
    recommendedCount: 0,
    lines: [{
      ...makeDay().lines[0],
      decision: { status: 'waiting', reason: 'before text not found' },
    }],
  });
  const retryHtml = B.learnDayHtml(retryData, { expanded: new Set(), busy: false });
  assert.ok(retryHtml.includes('before text not found'));
  assert.equal(retryHtml.includes('Ghi thất bại'), false);
  assert.equal(retryHtml.includes('class="bad"'), false);

  const partlyData = makeDay({
    state: 'partly',
    waiting: 1,
    lines: [
      makeDay().lines[0],
      {
        ...makeDay().lines[1],
        decision: { status: 'accepted', reason: 'ok' },
      },
    ],
    unapproved: [{ target: 'me.md', sha: 'abcdef1234', shortSha: 'abcdef1', at: '2026-12-25T10:00:00Z', lines: [{ sign: '+', text: '<script>bad</script>' }] }],
  });
  const partlyHtml = B.learnDayHtml(partlyData, { expanded: new Set(['2026-12-25#2']), busy: false });
  assert.equal(countButtons(partlyHtml, 'data-learn-decide='), 2);
  assert.ok(partlyHtml.includes('Đã nhận'));
  assert.ok(partlyHtml.includes('Sửa ngoài tab Học'));
  assert.equal(partlyHtml.includes('Thay đổi chưa duyệt'), false);
  assert.equal(/<script>/i.test(partlyHtml), false);
  assert.ok(partlyHtml.includes('&lt;script&gt;bad&lt;/script&gt;'));

  const doneData = makeDay({
    state: 'done',
    waiting: 0,
    recommendedCount: 0,
    lines: [
      { ...makeDay().lines[0], decision: { status: 'accepted' } },
      { ...makeDay().lines[1], decision: { status: 'rejected' } },
    ],
  });
  const doneHtml = B.learnDayHtml(doneData, { expanded: new Set(['2026-12-25#1', '2026-12-25#2']), busy: false });
  assert.equal(countButtons(doneHtml, 'data-learn-decide='), 0);
  assert.equal(countButtons(doneHtml, 'data-learn-recs='), 0);
  assert.equal(/Hoàn lại|Xét lại/i.test(doneHtml), false);

  const failedData = makeDay({
    state: 'failed',
    waiting: 0,
    failed: 1,
    recommendedCount: 0,
    lines: [{ ...makeDay().lines[0], decision: { status: 'failed', reason: 'permission denied' } }],
  });
  const failedHtml = B.learnDayHtml(failedData, { expanded: new Set(['2026-12-25#1']), busy: false });
  assert.equal(countButtons(failedHtml, 'data-learn-decide='), 0);
  assert.ok(failedHtml.includes('Lỗi'));
  assert.ok(failedHtml.includes('permission denied'));
});

test('learn-reader file view renders me.md privacy note, pagination, git history with Sửa ngoài tab Học, and escapes XSS', async () => {
  const { B } = loadReader();
  await B.ready;
  const html = B.learnFileHtml({
    target: 'me.md',
    total: 25,
    offset: 0,
    limit: 20,
    hasMore: true,
    lines: [{ ...makeDay().lines[0], title: '<img src=x>', decision: { status: 'accepted' } }],
    history: [{ sha: '1111111', shortSha: '1111111', at: '2026-12-25T12:00:00Z', subject: 'manual edit', unapproved: true, lines: [{ sign: '+', text: 'new line' }, { sign: '-', text: 'old line' }] }],
  }, { expanded: new Set([1]), busy: false });

  assert.ok(html.includes('không hiện phần còn lại của me.md'));
  assert.ok(html.includes('data-learn-more="me.md"'));
  assert.ok(html.includes('Sửa ngoài tab Học'));
  assert.equal(html.includes('Chưa duyệt'), false);
  assert.equal(/<img/i.test(html), false);
  assert.equal(countButtons(html, 'data-learn-decide='), 0);
});

test('reader navigates back/forward mixing Bank files and Học views', async () => {
  const docs: Record<string, object> = {
    'groups/alpha/guide.md': { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide', truncated: false },
  };
  const { B, el, back, fwd, pluginListeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: Object.values(docs) };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') { const p = input.path; return typeof p === 'string' ? docs[p] : undefined; }
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnFile') return { target: input.target, total: 0, offset: 0, limit: 20, hasMore: false, lines: [], history: [] };
    if (name === 'learnDecide') return { ok: true, ...input };
    return {};
  });
  await B.ready;

  await B.openFile('groups/alpha/guide.md');
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');

  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'v1' });
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.equal(back.disabled, false);

  await B.openLearn('file', 'me.md');
  assert.ok(el('#rlabel').textContent.includes('me.md'));
  assert.equal(back.disabled, false);
  assert.equal(fwd.disabled, true);

  await B.goBack();
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.equal(fwd.disabled, false);

  await B.goBack();
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.equal(back.disabled, true);

  await B.goForward();
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.ok(calls.some(c => c.name === 'learnDay' && c.input.day === '2026-12-25'));
});

test('reader preserves scrollTop after Nhận, Bỏ, and Làm theo gợi ý', async () => {
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnDecide') return { ok: true, ...input };
    if (name === 'learnApplyRecs') return { ok: true, applied: [1], skipped: 1, errors: [] };
    return {};
  });
  await B.ready;
  await B.openLearn('day', '2026-12-25');

  const fireBtn = async (dataset: Record<string, string>) => {
    el('#rmain').scrollTop = 345;
    fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(el('#rmain').scrollTop, 345);
  };

  await fireBtn({ learnDecide: 'accepted', day: '2026-12-25', num: '1' });
  await fireBtn({ learnDecide: 'rejected', day: '2026-12-25', num: '2' });
  await fireBtn({ learnRecs: '2026-12-25' });
});

const GUIDE_DOC = { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide', truncated: false };

const settleTicks = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };

test('reader keeps the owner last navigation when Nhận resolves after clicking away to a file', async () => {
  const decide = makeDeferred();
  let dayLoads = 0;
  const day = makeDay({ day: '2026-12-20' });
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [GUIDE_DOC] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') return input.path === GUIDE_DOC.path ? GUIDE_DOC : undefined;
    if (name === 'learnDay') { dayLoads += 1; return day; }
    if (name === 'learnDecide') return decide.promise;
    return {};
  });
  await B.ready;
  await B.openFile(GUIDE_DOC.path);
  await B.openLearn('day', day.day);
  assert.equal(dayLoads, 1);

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnDecide: 'accepted', day: day.day, num: '1' }, matches: () => false }) } });
  await new Promise(r => setImmediate(r));
  await B.openFile(GUIDE_DOC.path);
  decide.resolve({ ok: true });
  await settleTicks();

  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.equal(el('#rmain').innerHTML.includes('Ngày 20/12/2026'), false);
  assert.equal(dayLoads, 1, 'the decision must not reload the day the owner navigated away from');
  assert.deepEqual(structuredClone(B.historyState()), { history: [GUIDE_DOC.path, `learn:day:${day.day}`, GUIDE_DOC.path], index: 2, canBack: true, canForward: false });

  assert.equal(await B.goBack(), true);
  assert.ok(el('#rlabel').textContent.includes('20/12/2026'));
  assert.equal(await B.goBack(), true);
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
});

test('reader Back during a pending Nhận keeps the guide page, index, and a working Forward', async () => {
  const decide = makeDeferred();
  let dayLoads = 0;
  const day = makeDay({ day: '2026-12-20' });
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [GUIDE_DOC] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') return input.path === GUIDE_DOC.path ? GUIDE_DOC : undefined;
    if (name === 'learnDay') { dayLoads += 1; return day; }
    if (name === 'learnDecide') return decide.promise;
    return {};
  });
  await B.ready;
  await B.openFile(GUIDE_DOC.path);
  await B.openLearn('day', day.day);

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnDecide: 'accepted', day: day.day, num: '1' }, matches: () => false }) } });
  await new Promise(r => setImmediate(r));
  assert.equal(await B.goBack(), true);
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  decide.resolve({ ok: true });
  await settleTicks();

  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.equal(dayLoads, 1, 'the decision must not reload the day after Back');
  assert.deepEqual(structuredClone(B.historyState()), { history: [GUIDE_DOC.path, `learn:day:${day.day}`], index: 0, canBack: false, canForward: true });
  assert.equal(await B.goForward(), true);
  assert.ok(el('#rlabel').textContent.includes('20/12/2026'));
  assert.equal(dayLoads, 2);
});

test('reader restores the history index when a Back load fails so Back stays usable', async () => {
  let failFile = false;
  const day = makeDay({ day: '2026-12-20' });
  const { B, el, back } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [GUIDE_DOC] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') {
      if (failFile) throw new Error('worker down');
      return input.path === GUIDE_DOC.path ? GUIDE_DOC : undefined;
    }
    if (name === 'learnDay') return day;
    return {};
  });
  await B.ready;
  await B.openFile(GUIDE_DOC.path);
  await B.openLearn('day', day.day);

  failFile = true;
  assert.equal(await B.goBack(), false);
  assert.equal(el('#rlabel').textContent, 'Học / 20/12/2026');
  assert.deepEqual(structuredClone(B.historyState()), { history: [GUIDE_DOC.path, `learn:day:${day.day}`], index: 1, canBack: true, canForward: false });
  assert.equal(back.disabled, false, 'the Back button stays enabled so the owner can retry');

  failFile = false;
  assert.equal(await B.goBack(), true);
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
});

test('leaving a day during the post-decision reload keeps the new page scroll and focus', async () => {
  for (const action of ['decide', 'recs']) {
    const reload = makeDeferred();
    let dayLoads = 0;
    const day = makeDay({ day: '2026-12-20' });
    const { B, el, listeners, document } = loadReader(async (name, input) => {
      if (name === 'files') return { files: [GUIDE_DOC] };
      if (name === 'currentView') return null;
      if (name === 'currentFile') return { path: '' };
      if (name === 'file') return input.path === GUIDE_DOC.path ? GUIDE_DOC : undefined;
      if (name === 'learnDay') {
        dayLoads += 1;
        return dayLoads === 1 ? day : reload.promise;
      }
      if (name === 'learnDecide') return { ok: true, ...input };
      if (name === 'learnApplyRecs') return { ok: true, applied: [1], skipped: 0, errors: [] };
      return {};
    });
    await B.ready;
    await B.openLearn('day', day.day);
    el('#rmain').scrollTop = 345;
    const dataset: Record<string, string> = action === 'decide'
      ? { learnDecide: 'accepted', day: day.day, num: '1' }
      : { learnRecs: day.day };
    fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
    await settleTicks();
    assert.equal(dayLoads, 2, 'the post-decision reload started');

    await B.openFile(GUIDE_DOC.path);
    el('#rmain').scrollTop = 77;
    reload.resolve(day);
    await settleTicks();

    assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
    assert.equal(el('#rmain').scrollTop, 77, 'the old day scroll must not overwrite the new page');
    assert.equal(document.activeElement, el('#rmain'));
    assert.equal((document.activeElement as any)?.dataset?.learnDecide, undefined);
  }
});

test('reader keeps focus on the next waiting card after Nhận and Bỏ instead of dropping it onto the page', async () => {
  let day = makeDay();
  const { B, el, listeners, document } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    if (name === 'learnDecide') {
      const number = Number(input.number);
      const status = /** @type {'accepted'|'rejected'} */ (input.status === 'rejected' ? 'rejected' : 'accepted');
      day = { ...day, lines: day.lines.map(p => (p.number === number ? { ...p, decision: { status } } : p)) };
      return { ok: true, ...input };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);
  const find = focusableMain(el, document);

  const reject1 = find('[data-learn-decide="rejected"][data-day="2026-12-25"][data-num="1"]');
  assert.ok(reject1, 'reject button of card #1 exists');
  reject1.focus();
  assert.equal(document.activeElement, reject1);
  fireClick(listeners, { target: { closest: () => reject1 } });
  await settleTicks();

  const afterFirst = /** @type {any} */ (document.activeElement);
  assert.ok(afterFirst && afterFirst !== (document.body as any), 'focus stays inside the reader');
  assert.equal(afterFirst.attrs['data-learn-recs'], undefined, 'focus never lands on the bulk suggestion button');
  assert.equal(afterFirst.dataset.num, '2');
  assert.equal(afterFirst.dataset.learnDecide, 'rejected');

  const reject2 = find('[data-learn-decide="rejected"][data-day="2026-12-25"][data-num="2"]');
  assert.ok(reject2, 'reject button of card #2 exists');
  reject2.focus();
  fireClick(listeners, { target: { closest: () => reject2 } });
  await settleTicks();

  assert.equal(document.activeElement, el('#rmain'), 'no waiting card left: focus moves to the reader pane');
});

test('a freshly opened Học day focuses #rmain so PageDown and Space scroll without a click first', async () => {
  const { B, el, document } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay();
    return {};
  });
  await B.ready;
  await B.openLearn('day', '2026-12-25');
  assert.equal(document.activeElement, el('#rmain'));
  const html = readFileSync(new URL('./ui/reader.html', import.meta.url), 'utf8');
  assert.match(html, /<main id="rmain" tabindex="-1">/);
});

test('going Back or Forward into a day moves focus into #rmain so PageDown and Space scroll', async () => {
  const day = makeDay({ day: '2026-12-20' });
  const run = async (direction: 'back' | 'forward') => {
    const { B, el, back, fwd, document } = loadReader(async (name, input) => {
      if (name === 'files') return { files: [GUIDE_DOC] };
      if (name === 'currentView') return null;
      if (name === 'currentFile') return { path: '' };
      if (name === 'file') return input.path === GUIDE_DOC.path ? GUIDE_DOC : undefined;
      if (name === 'learnDay') return day;
      return {};
    });
    await B.ready;
    if (direction === 'back') {
      await B.openLearn('day', day.day);
      await B.openFile(GUIDE_DOC.path);
      document.activeElement = back;
      assert.equal(await B.goBack(), true);
    } else {
      await B.openFile(GUIDE_DOC.path);
      await B.openLearn('day', day.day);
      assert.equal(await B.goBack(), true);
      document.activeElement = fwd;
      assert.equal(await B.goForward(), true);
    }
    assert.ok(el('#rlabel').textContent.includes('20/12/2026'));
    assert.equal(document.activeElement, el('#rmain'));
  };
  await run('back');
  await run('forward');
});

test('Theo file day rows keep the date once in the day heading instead of repeating it per row', async () => {
  const { B } = loadReader();
  await B.ready;
  const line = { ...makeDay().lines[0], day: '2026-12-25', number: 1, title: 'Alpha rule', decision: { status: 'accepted' } };
  const html = B.learnFileHtml({
    target: 'me.md',
    total: 1,
    offset: 0,
    limit: 10,
    statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
    lines: [line],
    history: [],
    historyHasMore: false,
    hasMore: false,
  }, { expanded: new Set(), busy: false, status: 'accepted', q: '' });
  const start = html.indexOf('<div id="lq-results">');
  const end = html.indexOf('<section class="hist"');
  assert.ok(start >= 0 && end > start);
  const results = html.slice(start, end);
  assert.ok(results.includes('<div class="day-grp num">25/12/2026</div>'), 'day heading keeps the date');
  assert.equal((results.match(/25\/12\/2026/g) || []).length, 1, 'rows under the day heading drop the repeated date');
});

test('Lịch sử git commit buttons draw a visible focus outline inside the overflow-hidden row', () => {
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const item = /\.hist-item\{([^}]*)\}/.exec(readerCss);
  assert.ok(item && /overflow:hidden/.test(item[1]), '.hist-item clips its overflow');
  const weight = (s: string) => (s.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) || []).length;
  let winner: { weight: number; order: number; offset: string } | null = null;
  let order = 0;
  for (const css of [themeCss, readerCss]) {
    for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      order += 1;
      for (const selector of m[1].split(',').map(s => s.trim())) {
        if (!selector.includes(':focus-visible')) continue;
        const base = selector.replace(/:focus-visible/g, '').trim();
        const last = base.split(/\s+/).pop() || '';
        if (base !== '' && last !== '.hist-btn') continue;
        const decls: Record<string, string> = {};
        for (const part of m[2].split(';')) {
          const i = part.indexOf(':');
          if (i > 0) decls[part.slice(0, i).trim()] = part.slice(i + 1).trim();
        }
        const offset = decls['outline-offset'];
        if (offset === undefined) continue;
        const w = weight(selector);
        if (!winner || w > winner.weight || (w === winner.weight && order > winner.order)) winner = { weight: w, order, offset };
      }
    }
  }
  assert.ok(winner, 'a focus-visible outline-offset rule applies to .hist-btn');
  assert.ok(parseFloat(winner.offset) <= 0, `.hist-btn focus outline offset ${winner.offset} must stay inside the clipped row`);
});

test('Làm theo gợi ý sends only the proposal numbers shown on the page', async () => {
  const base = makeDay().lines[0];
  const day = makeDay({
    count: 4,
    waiting: 3,
    recommendedCount: 2,
    lines: [
      { ...base, number: 1 },
      { ...base, number: 2, recommendation: null },
      { ...base, number: 3, recommendation: 'reject' },
      { ...base, number: 4, decision: { status: 'accepted' } },
    ],
  });
  const { B, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    if (name === 'learnApplyRecs') return { ok: true, day: input.day, applied: [1, 3], skipped: 0, errors: [] };
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);

  calls.length = 0;
  fireClick(listeners, { target: { closest: () => ({ dataset: { learnRecs: day.day }, matches: () => false }) } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const apply = calls.find(c => c.name === 'learnApplyRecs');
  assert.ok(apply);
  assert.equal(apply.input.day, day.day);
  assert.deepEqual(Array.from(apply.input.numbers as number[]), [1, 3]);
});

test('bank.learn for the already-open day reloads it, a notifyOnly echo does not, and a number deep-link still reloads', async () => {
  let current = makeDay({ count: 1, waiting: 1, recommendedCount: 1, lines: [makeDay().lines[0]] });
  const { B, el, pluginListeners, calls } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return current;
    return {};
  });
  await B.ready;
  await B.openLearn('day', '2026-12-25');
  assert.equal(el('#rmain').innerHTML.includes('Bỏ bước cũ'), false);

  const loads = () => calls.filter(c => c.name === 'learnDay').length;
  const settle = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

  current = makeDay();
  const before = loads();
  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'ev-2' });
  await settle();
  assert.equal(loads(), before + 1);
  assert.ok(el('#rmain').innerHTML.includes('Bỏ bước cũ'));

  const afterReload = loads();
  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'sync-2', notifyOnly: true });
  await settle();
  assert.equal(loads(), afterReload);

  const beforeJump = loads();
  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'ev-3', number: 2 });
  await settle();
  assert.equal(loads(), beforeJump + 1);
  assert.ok(el('#rmain').innerHTML.includes('data-learn-key="2026-12-25#2"'));
});

test('bank.learn for the already-open file does not reload it or reset its file status and search', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted needle', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[1], day: '2026-12-27', number: 2, title: 'Rejected needle', decision: { status: 'rejected' } };
  const all = [acceptedLine, rejectedLine];
  const { B, el, listeners, pluginListeners, calls, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const status = typeof input.status === 'string' ? input.status : 'all';
      const q = typeof input.q === 'string' ? input.q.toLowerCase() : '';
      const queryMatched = all.filter(p => !q || p.title.toLowerCase().includes(q));
      const filtered = status === 'all' ? queryMatched : queryMatched.filter(p => p.decision.status === status);
      return {
        target: 'me.md',
        total: filtered.length,
        offset: 0,
        limit: Number(input.limit) || 10,
        statusCounts: {
          all: queryMatched.length,
          accepted: queryMatched.filter(p => p.decision.status === 'accepted').length,
          rejected: queryMatched.filter(p => p.decision.status === 'rejected').length,
          waiting: 0,
        },
        lines: filtered,
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
  const fileLoads = () => calls.filter(c => c.name === 'learnFile').length;

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnStatus: 'rejected' }, matches: () => false }) } });
  await settle();
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'needle', selectionStart: 6 } });
  flushTimers();
  await settle();
  const before = fileLoads();
  assert.ok(el('#rmain').innerHTML.includes('Rejected needle'));
  assert.equal(el('#rmain').innerHTML.includes('Accepted needle'), false);

  pluginListeners.get('bank.learn')!({ mode: 'file', key: 'me.md', id: 'ev-file' });
  await settle();
  assert.equal(fileLoads(), before);
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('data-learn-status="rejected" aria-pressed="true"'));
  assert.ok(html.includes('value="needle"'));
  assert.ok(html.includes('Rejected needle'));
});

test('a sidebar click on the open day reloads it through the worker, while the reader sync echo reloads nothing', async () => {
  const f = fakeOrca();
  let currentDay = makeDay({ count: 1, waiting: 1, recommendedCount: 1, lines: [makeDay().lines[0]] });
  const reader = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return currentDay;
    if (name === 'learnFile') return { target: 'me.md', total: 0, offset: 0, limit: 10, statusCounts: { all: 0, accepted: 0, rejected: 0, waiting: 0 }, lines: [], history: [], historyHasMore: false, hasMore: false };
    if (name === 'openLearn') return f.handlers.openLearn(input);
    return {};
  });
  const sidebar = loadSidebar(async (name, input) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
    if (name === 'learnDays') return { unchanged: false, rev: 'l1', pollMs: 60000, totalWaiting: 1, neverRun: false, days: [{ day: '2026-12-25', count: 1, waiting: 1, state: 'waiting' }], files: [] };
    if (name === 'openLearn') return f.handlers.openLearn(input);
    return {};
  });
  const posts: Array<{ event: string; payload: JsonObject }> = [];
  activate(f.orca);
  f.orca.panels.post = (event, payload) => {
    const obj = payload as JsonObject;
    posts.push({ event, payload: obj });
    reader.pluginListeners.get(event)?.(obj);
    sidebar.pluginListeners.get(event)?.(obj);
  };
  const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) { await settle(); return; }
      await new Promise(r => setImmediate(r));
    }
    assert.fail('condition not reached');
  };
  try {
    await Promise.all([reader.B.ready, sidebar.B.ready]);
    await reader.B.openLearn('day', '2026-12-25');
    const loads = () => reader.calls.filter(c => c.name === 'learnDay').length;
    assert.equal(loads(), 1);

    sidebar.B.setTab('learn');
    currentDay = makeDay();
    fireClick(sidebar.listeners, { target: { closest: () => ({ dataset: { learnDay: '2026-12-25' } }) } });
    await waitFor(() => posts.length === 1 && loads() === 2);
    assert.equal(posts[0].event, 'bank.learn');
    assert.equal(posts[0].payload.mode, 'day');
    assert.equal(posts[0].payload.key, '2026-12-25');
    assert.equal(posts[0].payload.notifyOnly, undefined);
    assert.ok(reader.el('#rmain').innerHTML.includes('Bỏ bước cũ'));
    assert.equal(loads(), 2);

    await reader.B.openLearn('file', 'me.md');
    fireClick(reader.listeners, { target: { closest: () => ({ dataset: { learnOpenDay: '2026-12-25' }, matches: () => false }) } });
    await waitFor(() => posts.length === 2 && posts[1].payload.notifyOnly === true);
    assert.equal(posts[1].event, 'bank.learn');
    assert.equal(loads(), 3);
  } finally {
    deactivate();
  }
});

test('day view groups headings with Chung cho mọi repo last and keeps stored numbers', async () => {
  const { B } = loadReader();
  await B.ready;
  const html = B.learnDayHtml(makeDay({
    lines: [
      { ...makeDay().lines[1], number: 1 },
      { ...makeDay().lines[0], number: 2, targets: [{ target: 'groups/beta/guide.md', group: 'beta', before: '', text: '- B' }] },
      { ...makeDay().lines[0], number: 3 },
    ],
  }), { expanded: new Set(), busy: false });

  const idxAlpha = html.indexOf('<h3>Alpha</h3>');
  const idxBeta = html.indexOf('<h3>Beta</h3>');
  const idxMe = html.indexOf('<h3>Chung cho mọi repo</h3>');
  assert.ok(idxAlpha > 0 && idxBeta > idxAlpha && idxMe > idxBeta);
  assert.ok(html.includes('#1'));
  assert.ok(html.includes('#2'));
  assert.ok(html.includes('#3'));
});

test('learn-reader day cards show 4-question chips with tooltips, aria labels and passed chips after open ones', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = makeDay().lines[0];
  const html = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [{ ...base, recommendation: null, reason: 'Lý do chung', answers: ['yes', 'no', 'unknown', 'yes'] }],
  }), { expanded: new Set(), busy: false });

  assert.equal(countButtons(html, '<span class="p '), 4);
  assert.equal(countButtons(html, 'class="p yes"'), 2);
  assert.equal(countButtons(html, 'class="p no"'), 1);
  assert.equal(countButtons(html, 'class="p unk"'), 1);
  assert.ok(html.includes('✓ 1. Bằng chứng'));
  assert.ok(html.includes('✗ 2. Lâu dài'));
  assert.ok(html.includes('? 3. Cần sửa'));
  assert.ok(html.includes('✓ 4. Hiệu quả'));
  assert.ok(html.includes('data-q="Lời bạn nói có ủng hộ thay đổi này không?"'));
  assert.ok(html.includes('data-q="Có áp dụng vượt ra ngoài tác vụ hiện tại không?"'));
  assert.ok(html.includes('data-q="Có thật sự cần sửa hướng dẫn (chưa trùng/chưa có guard) không?"'));
  assert.ok(html.includes('data-q="Thay đổi này có cải thiện hành vi sau này không?"'));
  assert.equal(countButtons(html, 'tabindex="0"'), 4);
  assert.ok(html.includes('<span class="p no" tabindex="0" data-q="Có áp dụng vượt ra ngoài tác vụ hiện tại không?" aria-label="Không đạt: Có áp dụng vượt ra ngoài tác vụ hiện tại không?">✗ 2. Lâu dài</span>'));
  assert.ok(html.includes('<span class="p unk" tabindex="0" data-q="Có thật sự cần sửa hướng dẫn (chưa trùng/chưa có guard) không?" aria-label="Chưa rõ: Có thật sự cần sửa hướng dẫn (chưa trùng/chưa có guard) không?">? 3. Cần sửa</span>'));
  assert.equal(/title="Lời bạn nói/.test(html), false);
  assert.equal(html.includes('class="qp'), false);
  assert.ok(html.includes('<dt>Gợi ý</dt><dd><div class="pills open"><span class="p no"'));
  assert.ok(html.includes('</div><p class="why">Lý do chung</p><div class="pills"><span class="p yes"'));
  assert.ok(html.indexOf('✗ 2. Lâu dài') < html.indexOf('✓ 1. Bằng chứng'));
  assert.equal(html.includes('yes / no'), false);

  const partial = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [{ ...base, recommendation: null, reason: 'Lý do chung', answers: ['yes', 'no'] }],
  }), { expanded: new Set(), busy: false });
  assert.equal(countButtons(partial, 'class="p '), 0);
  assert.equal(partial.includes('q-pills'), false);
  assert.equal(partial.includes('4 câu hỏi'), false);
  assert.ok(partial.includes('<dt>Gợi ý</dt><dd><p class="why">Lý do chung</p></dd>'));

  const allYes = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [{ ...base, recommendation: 'accept', reason: 'Đủ cả 4', answers: ['yes', 'yes', 'yes', 'yes'] }],
  }), { expanded: new Set(), busy: false });
  assert.ok(allYes.includes('<dt>Gợi ý Nhận</dt><dd><p class="why">Đủ cả 4</p><div class="pills">'));
  assert.equal(allYes.includes('pills open'), false);
  assert.equal(allYes.includes('class="tg"'), false);
});

test('learn-reader chip tooltips show on hover and keyboard focus through generated content', () => {
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const tip = /\.f \.p:hover::after,\.f \.p:focus::after\{([^}]*)\}/.exec(readerCss);
  assert.ok(tip, 'tooltip rule for chips exists');
  assert.match(tip[1], /content:attr\(data-q\)/);
  assert.match(tip[1], /position:absolute/);
  assert.match(tip[1], /max-width:260px/);
  assert.match(tip[1], /white-space:normal/);
  assert.match(readerCss, /\.f \.p:focus-visible\{[^}]*outline:/);
});

test('learn-reader day view renders sticky group headers, counts, and the group filter bar', async () => {
  const { B } = loadReader();
  await B.ready;
  const html = B.learnDayHtml(makeWaitingDay(), { expanded: new Set(), busy: false });

  assert.equal(countButtons(html, '<section class="grp-3b"'), 3);
  assert.ok(html.includes('<div class="grp-3b-h"><span class="grp-dot"></span><h3>Alpha</h3><span class="tag wait">2 chờ</span></div>'));
  assert.ok(html.includes('<div class="grp-3b-h"><span class="grp-dot"></span><h3>Beta</h3><span class="tag wait">1 chờ</span></div>'));
  assert.ok(html.includes('<div class="grp-3b-h"><span class="grp-dot"></span><h3>Chung cho mọi repo</h3><span class="tag wait">1 chờ</span></div>'));

  const idxAlpha = html.indexOf('<h3>Alpha</h3>');
  const idxBeta = html.indexOf('<h3>Beta</h3>');
  const idxMe = html.indexOf('<h3>Chung cho mọi repo</h3>');
  assert.ok(idxAlpha > 0 && idxBeta > idxAlpha && idxMe > idxBeta);

  assert.ok(html.includes('<div class="jump-bar"><button class="jp" data-learn-filter="__all__" aria-pressed="true">Tất cả (4)</button>'));
  assert.equal(countButtons(html, 'data-learn-filter="'), 4);
  assert.equal(countButtons(html, 'aria-pressed="true"'), 1);
  assert.ok(html.includes(`data-learn-filter="alpha"${B.hs('alpha')} aria-pressed="false"`));
  assert.ok(html.includes('<span class="grp-dot"></span>Alpha (2)</button>'));
  assert.ok(html.includes('<span class="grp-dot"></span>Beta (1)</button>'));
  assert.ok(html.includes('<span class="grp-dot"></span>Chung cho mọi repo (1)</button>'));
  assert.ok(html.indexOf('<div class="jump-bar">') < html.indexOf('<section class="grp-3b"'));
});

test('learn-reader group filter click shows only that group and resets on day change or missing group', async () => {
  const makeAlpha = (number: number, title: string) => ({
    ...makeDay().lines[0],
    number,
    title,
    targets: [{ target: 'groups/alpha/guide.md', group: 'alpha', before: '', text: '- A' }],
  });
  const beta = { ...makeDay().lines[0], number: 2, title: 'Beta one', targets: [{ target: 'groups/beta/guide.md', group: 'beta', before: '', text: '- B' }] };
  const me = { ...makeDay().lines[1], number: 4, title: 'Chung one' };
  const make = (d: string, lines: unknown[]) => makeDay({ day: d, count: lines.length, waiting: lines.length, recommendedCount: 0, lines });
  const d1 = make('2026-12-26', [makeAlpha(1, 'Alpha one'), beta, makeAlpha(3, 'Alpha two'), me]);
  const d2 = make('2026-12-27', [makeAlpha(1, 'Alpha one'), beta, makeAlpha(3, 'Alpha two'), me]);
  const d2NoBeta = make('2026-12-27', [makeAlpha(1, 'Alpha one'), makeAlpha(3, 'Alpha two'), me]);
  let current = d1;
  const { B, el, listeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return current;
    return {};
  });
  await B.ready;
  await B.openLearn('day', d1.day);

  const clickFilter = (key: string) => {
    const pill = { dataset: { learnFilter: key }, matches: () => false };
    fireClick(listeners, { target: { closest: (selector?: string) => (selector === '[data-learn-filter]' ? pill : null) } });
  };

  clickFilter('beta');
  const betaHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(betaHtml, '<section class="grp-3b"'), 1);
  assert.ok(betaHtml.includes('<h3>Beta</h3>'));
  assert.equal(betaHtml.includes('<h3>Alpha</h3>'), false);
  assert.equal(betaHtml.includes('<h3>Chung cho mọi repo</h3>'), false);
  assert.ok(betaHtml.includes('Beta one'));
  assert.equal(betaHtml.includes('Alpha one'), false);
  assert.equal(betaHtml.includes('Chung one'), false);
  assert.equal(countButtons(betaHtml, 'aria-pressed="true"'), 1);
  assert.ok(betaHtml.includes(`data-learn-filter="beta"${B.hs('beta')} aria-pressed="true"`));

  clickFilter('__all__');
  const allHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(allHtml, '<section class="grp-3b"'), 3);
  assert.ok(allHtml.includes('<h3>Alpha</h3>'));
  assert.ok(allHtml.includes('<h3>Beta</h3>'));
  assert.ok(allHtml.includes('<h3>Chung cho mọi repo</h3>'));
  assert.ok(allHtml.includes('data-learn-filter="__all__" aria-pressed="true"'));

  clickFilter('beta');
  assert.equal(countButtons(el('#rmain').innerHTML, '<section class="grp-3b"'), 1);
  current = d2;
  await B.openLearn('day', d2.day);
  const resetHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(resetHtml, '<section class="grp-3b"'), 3);
  assert.ok(resetHtml.includes('data-learn-filter="__all__" aria-pressed="true"'));

  clickFilter('beta');
  current = d2NoBeta;
  await B.openLearn('day', d2.day);
  const fallbackHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(fallbackHtml, '<section class="grp-3b"'), 2);
  assert.ok(fallbackHtml.includes('<h3>Alpha</h3>'));
  assert.equal(fallbackHtml.includes('<h3>Beta</h3>'), false);
  assert.ok(fallbackHtml.includes('data-learn-filter="__all__" aria-pressed="true"'));
});

test('Làm theo gợi ý counts and sends only the proposals visible under the active group filter', async () => {
  const line = (number: number, group: string, recommendation: string | null) => ({
    ...makeDay().lines[0],
    number,
    recommendation,
    targets: [{ target: `groups/${group}/guide.md`, group, before: '', text: `- ${group}` }],
  });
  const day = makeDay({
    count: 6,
    waiting: 6,
    recommendedCount: 4,
    lines: [
      line(1, 'alpha', 'accept'),
      line(2, 'beta', 'accept'),
      line(3, 'alpha', 'reject'),
      line(4, 'beta', 'accept'),
      line(5, 'alpha', null),
      line(6, 'gamma', null),
    ],
  });
  const { B, el, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    if (name === 'learnApplyRecs') return { ok: true, day: input.day, applied: input.numbers, skipped: 0, errors: [] };
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);

  const clickFilter = (key: string) => {
    const pill = { dataset: { learnFilter: key }, matches: () => false };
    fireClick(listeners, { target: { closest: (selector?: string) => (selector === '[data-learn-filter]' ? pill : null) } });
  };
  const bulkButtons = () => [...el('#rmain').innerHTML.matchAll(/<button[^>]*data-learn-recs="[^>]*>[^<]*<\/button>/g)].map(m => m[0]);
  const assertBulkLabel = (label: string) => {
    const buttons = bulkButtons();
    assert.equal(buttons.length, 1);
    assert.ok(buttons[0].includes(`>${label}</button>`), buttons[0]);
    assert.doesNotMatch(buttons[0], /cả ngày|đang ẩn/);
  };
  const clickBulk = async () => {
    calls.length = 0;
    fireClick(listeners, { target: { closest: () => ({ dataset: { learnRecs: day.day }, matches: () => false }) } });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    return calls.filter(c => c.name === 'learnApplyRecs').map(c => Array.from(c.input.numbers as number[]));
  };

  assertBulkLabel('Làm theo gợi ý (3 nhận · 1 bỏ)');

  clickFilter('alpha');
  assertBulkLabel('Làm theo gợi ý (1 nhận · 1 bỏ)');
  assert.deepEqual(await clickBulk(), [[1, 3]]);

  clickFilter('beta');
  assertBulkLabel('Làm theo gợi ý (2 nhận)');
  assert.deepEqual(await clickBulk(), [[2, 4]]);

  clickFilter('gamma');
  assert.ok(el('#rmain').innerHTML.includes('<h3>Gamma</h3>'));
  assert.deepEqual(bulkButtons(), []);

  clickFilter('__all__');
  assertBulkLabel('Làm theo gợi ý (3 nhận · 1 bỏ)');
  assert.deepEqual(await clickBulk(), [[1, 2, 3, 4]]);
});

test('learn-reader filters a real group named all separately from the all-groups pill', async () => {
  const allGroup = { ...makeDay().lines[0], number: 1, title: 'All one', targets: [{ target: 'groups/all/guide.md', group: 'all', before: '', text: '- ALL' }] };
  const beta = { ...makeDay().lines[0], number: 2, title: 'Beta one', targets: [{ target: 'groups/beta/guide.md', group: 'beta', before: '', text: '- B' }] };
  const day = makeDay({ count: 2, waiting: 2, recommendedCount: 0, lines: [allGroup, beta] });
  const { B, el, listeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);

  const clickFilter = (key: string) => {
    const pill = { dataset: { learnFilter: key }, matches: () => false };
    fireClick(listeners, { target: { closest: (selector?: string) => (selector === '[data-learn-filter]' ? pill : null) } });
  };

  clickFilter('all');
  const allGroupHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(allGroupHtml, '<section class="grp-3b"'), 1);
  assert.ok(allGroupHtml.includes('<h3>All</h3>'));
  assert.equal(allGroupHtml.includes('<h3>Beta</h3>'), false);
  assert.match(allGroupHtml, /data-learn-filter="all"[^>]*aria-pressed="true"/);
  assert.match(allGroupHtml, /data-learn-filter="__all__" aria-pressed="false"/);

  clickFilter('__all__');
  const everyHtml = el('#rmain').innerHTML;
  assert.equal(countButtons(everyHtml, '<section class="grp-3b"'), 2);
  assert.ok(everyHtml.includes('<h3>All</h3>'));
  assert.ok(everyHtml.includes('<h3>Beta</h3>'));
  assert.match(everyHtml, /data-learn-filter="__all__" aria-pressed="true"/);
});

test('learn-reader filter click restores focus to the selected pill', async () => {
  const day = makeWaitingDay();
  const { B, document, listeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);

  const focused: string[] = [];
  (document as any).querySelectorAll = () => [
    { dataset: { learnFilter: 'alpha' }, focus: () => focused.push('alpha') },
    { dataset: { learnFilter: 'beta' }, focus: () => focused.push('beta') },
    { dataset: { learnFilter: '__all__' }, focus: () => focused.push('__all__') },
  ];
  const pill = { dataset: { learnFilter: 'beta' }, matches: () => false };
  fireClick(listeners, { target: { closest: (selector?: string) => (selector === '[data-learn-filter]' ? pill : null) } });
  assert.deepEqual(focused, ['beta']);
});

test('sidebar and reader CSS keep day label left-aligned and header status tag vertically centered', () => {
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  assert.doesNotMatch(sidebarCss, /\.nv\.lr-day \.num(?:,|\{)[^}]*color:/);
  assert.match(sidebarCss, /\.nv\.lr-file \.num\{[^}]*color:var\(--soft\)/);
  assert.match(sidebarCss, /\.d1-acc\{color:var\(--green\)/);
  assert.match(sidebarCss, /\.d1-rej\{color:color-mix\(in srgb,var\(--red\) 72%,var\(--soft\)\)/);
  assert.match(sidebarCss, /\.nv\.lr-day b>\.num:last-child,\.nv\.lr-file b>\.num:last-child\{margin-left:auto\}/);
  assert.match(sidebarCss, /\.nv\.lr-day\.err \.st\{/);
  assert.match(readerCss, /\.lh\{[^}]*align-items:center/);
  assert.match(readerCss, /\.lh h1\{[^}]*line-height:1\.25/);
  assert.match(readerCss, /\.lh \.tag\{[^}]*line-height:1\.25/);
  assert.doesNotMatch(readerCss, /\.tag\.wait\{[^}]*margin-bottom/);
});

test('reader CSS styles sticky group headers, filter pills, and the three-block learn card', () => {
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  assert.match(readerCss, /\.jump-bar\{[^}]*display:flex/);
  assert.match(readerCss, /\.jp\{[^}]*background:var\(--card\)/);
  assert.match(readerCss, /\.jp:hover\{[^}]*background:var\(--hov\)/);
  assert.match(readerCss, /\.jp\[aria-pressed=true\]\{[^}]*background:var\(--pri\)/);
  assert.match(readerCss, /\.grp-dot\{[^}]*border-radius:50%/);
  assert.match(readerCss, /\.grp-3b\{[^}]*--gcol:hsl\(var\(--h,239\) 65% 52%\)/);
  assert.match(readerCss, /\.grp-3b \+ \.grp-3b\{[^}]*border-top:2px solid var\(--line\)/);
  assert.match(readerCss, /\.grp-3b-h\{[^}]*position:sticky[^}]*top:0/);
  assert.match(readerCss, /\.grp-3b-h\{[^}]*backdrop-filter:blur\(6px\)/);
  assert.match(readerCss, /\.grp-3b-h h3\{[^}]*margin:0/);
  assert.equal(readerCss.includes('.lgrp'), false);
  assert.match(readerCss, /\.lin\{[^}]*container-type:inline-size/);
  assert.match(readerCss, /\.f\{[^}]*grid-template-columns:100px minmax\(0,1fr\)/);
  assert.match(readerCss, /\.f\{[^}]*row-gap:8px/);
  assert.match(readerCss, /\.f\{[^}]*border-top:1px solid var\(--line\)/);
  assert.match(readerCss, /\.f dt\{[^}]*text-transform:uppercase/);
  assert.match(readerCss, /\.f dt\.old\{color:var\(--red\)\}/);
  assert.match(readerCss, /\.f \.old\{[^}]*text-decoration:none/);
  assert.match(readerCss, /\.f \.old time\{[^}]*color:var\(--red\)/);
  assert.match(readerCss, /\.f \.sep\{[^}]*grid-column:1 \/ -1/);
  assert.match(readerCss, /\.ctx\{color:var\(--soft\)\}/);
  assert.match(readerCss, /\.quote\{[^}]*border-left:2px solid color-mix\(in srgb,var\(--pri\) 60%,var\(--line\)\)/);
  assert.match(readerCss, /\.quote li,\.row li\{[^}]*grid-template-columns:44px minmax\(0,1fr\)/);
  assert.match(readerCss, /\.quote li\.nodate,\.row li\.nodate\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(readerCss, /\.quote div\{font-style:italic\}/);
  assert.match(readerCss, /\.f \.rule\{[^}]*font-weight:600/);
  assert.match(readerCss, /\.tgt\+\.tgt\{margin-top:12px\}/);
  assert.match(readerCss, /\.open\{[^}]*color:var\(--cy\)/);
  assert.match(readerCss, /\.dif \.add\{[^}]*var\(--green\) 13%/);
  assert.match(readerCss, /\.dif \.del\{[^}]*var\(--red\) 13%/);
  assert.match(readerCss, /\.tg\{[^}]*grid-template-columns:max-content minmax\(0,1fr\)/);
  assert.match(readerCss, /\.pills\{[^}]*display:flex/);
  assert.match(readerCss, /\.pills\.open\{margin-bottom:6px\}/);
  assert.match(readerCss, /\.f \.p\{[^}]*position:relative/);
  assert.match(readerCss, /@container \(max-width:520px\)\{/);
  assert.match(readerCss, /@container \(max-width:520px\)\{\s*\.f\{grid-template-columns:minmax\(0,1fr\);row-gap:2px\}/);
  assert.match(readerCss, /@container \(max-width:520px\)\{[\s\S]*\.f dd\{margin-bottom:8px\}/);
  assert.match(readerCss, /@container \(max-width:520px\)\{[\s\S]*\.tg\{grid-template-columns:minmax\(0,1fr\);gap:4px\}/);
  assert.match(readerCss, /@container \(max-width:520px\)\{[\s\S]*\.tg \.p\{justify-self:start\}/);
});

test('file view shows day per row and clicking a waiting line opens its day', async () => {
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnFile') {
      return {
        target: 'groups/alpha/howto/deploy.md',
        total: 1,
        offset: 0,
        limit: 20,
        hasMore: false,
        lines: [makeDay().lines[0]],
        history: [],
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'groups/alpha/howto/deploy.md');
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('25/12/2026'));
  assert.ok(html.includes('data-learn-open-day="2026-12-25"'));

  fireClick(listeners, { target: { closest: () => ({ dataset: { learnOpenDay: '2026-12-25' }, matches: () => false }) } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
});

test('sidebar hides group filter #sg in Theo ngày unless search is active, and shows failed days as lỗi', async () => {
  const { B, el, listeners } = loadSidebar();
  await B.ready;
  B.setLearnData({
    totalWaiting: 1,
    neverRun: false,
    days: [{
      day: '2026-12-25',
      kind: 'learn',
      count: 1,
      waiting: 0,
      failed: 1,
      accepted: 0,
      rejected: 0,
      state: 'failed',
    }],
    files: [{ target: 'groups/alpha/guide.md', kind: 'guide', count: 1, unapproved: 0 }],
  });
  B.setTab('learn');
  assert.equal(el('#sg').hidden, true);

  const dayHtml = B.sidebarHtml();
  assert.ok(dayHtml.includes('class="nv lr-day err"'));
  assert.ok(dayHtml.includes('>lỗi<'));

  listeners.get('input')[0]({ target: { id: 'sq', value: 'abc' } });
  B.render();
  assert.equal(el('#sg').hidden, false);

  listeners.get('input')[0]({ target: { id: 'sq', value: '' } });
  fireClick(listeners, { target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  assert.equal(el('#sg').hidden, false);
});

test('file view opens accepted with 10 lines and 10 commits, chips, q search, and focus/scroll preservation', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted needle', rule: 'Rule needle', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Rejected one', decision: { status: 'rejected' } };
  const waitingLine = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Waiting one', decision: { status: 'waiting' } };
  const all = [acceptedLine, rejectedLine, waitingLine];
  const { B, el, listeners, calls, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const status = typeof input.status === 'string' ? input.status : 'all';
      const q = typeof input.q === 'string' ? input.q.toLowerCase() : '';
      const queryMatched = all.filter(p => !q || `${p.title} ${p.rule || ''}`.toLowerCase().includes(q));
      const filtered = status === 'all' ? queryMatched : queryMatched.filter(p => p.decision.status === status);
      const statusCounts = {
        all: queryMatched.length,
        accepted: queryMatched.filter(p => p.decision.status === 'accepted').length,
        rejected: queryMatched.filter(p => p.decision.status === 'rejected').length,
        waiting: queryMatched.filter(p => p.decision.status === 'waiting').length,
      };
      return {
        target: 'me.md',
        total: filtered.length,
        fileTotal: all.length,
        offset: Number(input.offset) || 0,
        limit: Number(input.limit) || 20,
        statusCounts,
        lines: filtered,
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    if (name === 'learnDay') return makeDay({ day: input.day });
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const firstCall = calls.filter(c => c.name === 'learnFile').at(-1)!;
  assert.deepEqual(
    { status: firstCall.input.status, q: firstCall.input.q, offset: firstCall.input.offset, limit: firstCall.input.limit, gitOffset: firstCall.input.gitOffset, gitLimit: firstCall.input.gitLimit },
    { status: 'accepted', q: '', offset: 0, limit: 10, gitOffset: 0, gitLimit: 10 },
  );
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Tất cả (3)'));
  assert.ok(html.includes('Đã nhận (1)'));
  assert.ok(html.includes('Đã bỏ (1)'));
  assert.ok(html.includes('Chờ duyệt (1)'));
  assert.ok(html.includes(`data-learn-status="accepted" aria-pressed="true"`));
  assert.ok(html.includes('id="lq"'));
  assert.ok(html.includes('placeholder="Tìm nhanh trong me.md (vd: worktree, PID)"'));
  assert.ok(html.includes('Accepted needle'));
  assert.equal(html.includes('Rejected one'), false);
  assert.equal(html.includes('Waiting one'), false);
  assert.ok(html.includes('class="day-grp num">27/12/2026</div>'));
  assert.ok(html.includes('data-learn-toggle="2026-12-27#1"'));

  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  el('#rmain').scrollTop = 210;
  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(calls.filter(c => c.name === 'learnFile').at(-1)!.input.status, 'rejected');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Rejected one'));
  assert.ok(html.includes('Đã bỏ'));
  assert.ok(html.includes(`data-learn-status="rejected" aria-pressed="true"`));
  assert.equal(el('#rmain').scrollTop, 210);

  const lq = el('#lq');
  const focused: string[] = [];
  const selection: number[] = [];
  (lq as any).focus = () => focused.push('lq');
  (lq as any).setSelectionRange = (a: number) => selection.push(a);
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'needle', selectionStart: 6 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const searchCall = calls.filter(c => c.name === 'learnFile').at(-1)!;
  assert.equal(searchCall.input.q, 'needle');
  assert.equal(searchCall.input.status, 'rejected');
  assert.equal(searchCall.input.limit, 10);
  assert.deepEqual(focused, ['lq']);
  assert.deepEqual(selection, [6]);
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('value="needle"'));
  assert.ok(html.includes('Không có đề xuất nào khớp bộ lọc này.'));
  assert.equal(html.includes('Chưa có đề xuất nào cho file này.'), false);
  assert.equal(el('#rmain').scrollTop, 210);
});

test('file view says nothing matches the filter only when the file has proposals, and keeps the no-proposals message for an empty file', async () => {
  const { B, el } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      return {
        target: 'me.md',
        total: 0,
        fileTotal: 0,
        offset: 0,
        limit: 10,
        statusCounts: { all: 0, accepted: 0, rejected: 0, waiting: 0 },
        lines: [],
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const emptyHtml = el('#rmain').innerHTML;
  assert.ok(emptyHtml.includes('Chưa có đề xuất nào cho file này.'));
  assert.equal(emptyHtml.includes('khớp bộ lọc'), false);

  const filteredHtml = B.learnFileHtml({
    target: 'me.md',
    total: 0,
    fileTotal: 3,
    offset: 0,
    limit: 10,
    statusCounts: { all: 3, accepted: 0, rejected: 0, waiting: 3 },
    lines: [],
    history: [],
    historyHasMore: false,
    hasMore: false,
  }, { status: 'accepted' });
  assert.ok(filteredHtml.includes('Không có đề xuất nào khớp bộ lọc này.'));
  assert.equal(filteredHtml.includes('Chưa có đề xuất nào cho file này.'), false);
});

test('file view groups days by month, keeps older months collapsed, expands them, and appends 20 lines', async () => {
  const decOne = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Dec one', decision: { status: 'accepted' } };
  const novOne = { ...makeDay().lines[0], day: '2026-11-28', number: 2, title: 'Nov one', decision: { status: 'accepted' } };
  const extra = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Extra line', decision: { status: 'accepted' } };
  const { B, el, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const offset = Number(input.offset) || 0;
      const lines = offset === 0 ? [decOne, novOne] : [extra];
      return {
        target: 'me.md',
        total: 3,
        offset,
        limit: Number(input.limit) || 10,
        nextOffset: offset + lines.length,
        statusCounts: { all: 3, accepted: 3, rejected: 0, waiting: 0 },
        lines,
        history: [],
        historyHasMore: false,
        hasMore: offset === 0,
        nextMonth: offset === 0 ? '2026-12' : null,
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Tháng 12/2026'));
  assert.ok(html.includes('Tháng 11/2026'));
  assert.ok(html.includes('Dec one'));
  assert.equal(html.includes('Nov one'), false);
  assert.ok(html.includes('data-learn-month="2026-11" aria-expanded="false"'));
  assert.ok(html.includes('Xem thêm 1 trong tháng 12'));

  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  click({ learnMonth: '2026-11' });
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Nov one'));
  assert.ok(html.includes('data-learn-month="2026-11" aria-expanded="true"'));

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const moreCall = calls.filter(c => c.name === 'learnFile').at(-1)!;
  assert.equal(moreCall.input.offset, 2);
  assert.equal(moreCall.input.limit, 20);
  assert.equal(moreCall.input.status, 'accepted');
  assert.equal(moreCall.input.q, '');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Extra line'));
  assert.equal(html.includes('data-learn-more='), false);
});

test('Xem thêm names the next page month and row count, and opens that month once loaded', async () => {
  const decOne = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Dec one', decision: { status: 'accepted' } };
  const decTwo = { ...makeDay().lines[0], day: '2026-12-26', number: 2, title: 'Dec two', decision: { status: 'accepted' } };
  const novOne = { ...makeDay().lines[0], day: '2026-11-28', number: 3, title: 'Nov one', decision: { status: 'accepted' } };
  const novTwo = { ...makeDay().lines[0], day: '2026-11-27', number: 4, title: 'Nov two', decision: { status: 'accepted' } };
  const page = (offset: number, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: 5,
    offset,
    limit: offset === 0 ? 10 : 20,
    nextOffset: offset + lines.length,
    statusCounts: { all: 5, accepted: 5, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const { B, el, listeners, calls, document } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const offset = Number(input.offset) || 0;
      if (offset === 0) return page(0, [decOne, decTwo], { hasMore: true, nextMonth: '2026-11' });
      return page(offset, [novOne, novTwo]);
    }
    return {};
  });
  focusableMain(el, document);
  await B.ready;
  await B.openLearn('file', 'me.md');
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Xem thêm 3 trong tháng 11'));
  assert.equal(html.includes('Nov one'), false);

  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const moreCall = calls.filter(c => c.name === 'learnFile').at(-1)!;
  assert.equal(moreCall.input.offset, 2);
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Nov one'));
  assert.ok(html.includes('Nov two'));
  assert.equal(html.includes('data-learn-more='), false);
  const active = /** @type {any} */ (document.activeElement);
  assert.notEqual(active, el('#rmain'), 'focus does not fall back to the top of the reader');
  assert.equal(active.dataset.learnToggle, '2026-11-28#3', 'focus lands on the first newly revealed row');

  const mixed = B.learnFileResultsHtml(page(0, [decOne, decTwo], { hasMore: true, nextMonth: null }), { expanded: new Set(), busy: false, q: '' });
  assert.equal(mixed.includes('trong tháng'), false);
  assert.ok(mixed.includes('Xem thêm 3'));
});

test('Xem thêm does not repeat a row returned again after proposals changed between pages', async () => {
  const row = (number: number, title: string) => ({ ...makeDay().lines[0], day: '2026-12-27', number, title, decision: { status: 'accepted' } });
  const r1 = row(1, 'Row one');
  const r2 = row(2, 'Row two');
  const r3 = row(3, 'Row three');
  const page = (offset: number, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: 4,
    offset,
    limit: offset === 0 ? 10 : 20,
    nextOffset: offset + lines.length,
    statusCounts: { all: 4, accepted: 4, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const second = makeDeferred();
  const third = makeDeferred();
  const { B, el, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const offset = Number(input.offset) || 0;
      if (offset === 0) return page(0, [r1, r2], { hasMore: true, nextMonth: '2026-12' });
      if (offset === 2) return second.promise;
      if (offset === 4) return third.promise;
      return page(offset, []);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
  const rowCount = (html: string, number: number) => (html.match(new RegExp(`data-learn-key="2026-12-27#${number}"`, 'g')) || []).length;

  click({ learnMore: 'me.md' });
  await settle();
  assert.equal(calls.filter(c => c.name === 'learnFile').at(-1)!.input.offset, 2);
  second.resolve(page(2, [r2, r3], { hasMore: true, nextMonth: '2026-12' }));
  await settle();
  let html = el('#rmain').innerHTML;
  assert.equal(rowCount(html, 2), 1, 'the repeated row is shown once');
  assert.equal(rowCount(html, 3), 1);
  assert.ok(html.includes('data-learn-more="me.md"'));

  click({ learnMore: 'me.md' });
  await settle();
  assert.equal(calls.filter(c => c.name === 'learnFile').at(-1)!.input.offset, 4, 'the next page starts after the rows the server returned');
  third.resolve(page(4, [], { hasMore: false }));
  await settle();
  html = el('#rmain').innerHTML;
  assert.equal(rowCount(html, 2), 1);
  assert.equal(rowCount(html, 3), 1);
  assert.equal(html.includes('data-learn-more='), false);
});

test('Xem thêm counts remaining rows from the server offset after a page repeats a row', async () => {
  const row = (number: number, title: string) => ({ ...makeDay().lines[0], day: '2026-12-27', number, title, decision: { status: 'accepted' } });
  const r1 = row(1, 'Row one');
  const r2 = row(2, 'Row two');
  const r3 = row(3, 'Row three');
  const page = (offset: number, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: 6,
    offset,
    limit: offset === 0 ? 10 : 20,
    nextOffset: offset + lines.length,
    statusCounts: { all: 6, accepted: 6, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const second = makeDeferred();
  const third = makeDeferred();
  const { B, el, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const offset = Number(input.offset) || 0;
      if (offset === 0) return page(0, [r1, r2], { hasMore: true });
      if (offset === 2) return second.promise;
      if (offset === 4) return third.promise;
      return page(offset, [], { hasMore: false });
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
  const rowCount = (html: string, number: number) => (html.match(new RegExp(`data-learn-key="2026-12-27#${number}"`, 'g')) || []).length;

  click({ learnMore: 'me.md' });
  await settle();
  second.resolve(page(2, [r2, r3], { hasMore: true }));
  await settle();
  let html = el('#rmain').innerHTML;
  assert.equal(rowCount(html, 1), 1);
  assert.equal(rowCount(html, 2), 1, 'the repeated row is shown once');
  assert.equal(rowCount(html, 3), 1);
  assert.ok(html.includes('Xem thêm 2'), 'remaining rows count from the server offset');
  assert.equal(html.includes('Xem thêm 3'), false);

  click({ learnMore: 'me.md' });
  await settle();
  assert.equal(calls.filter(c => c.name === 'learnFile').at(-1)!.input.offset, 4);
  third.resolve(page(4, [], { hasMore: false }));
  await settle();
  html = el('#rmain').innerHTML;
  assert.equal(html.includes('data-learn-more='), false);
});

test('file view git history rows collapse, show badges and stats, expand diff, and paginate commits while preserving state', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Visible line', decision: { status: 'accepted' } };
  const allHistory = Array.from({ length: 12 }, (_, i) => ({
    sha: `sha${i}`,
    shortSha: `sha${i}`,
    at: '2026-12-27T10:00:00Z',
    subject: `commit ${i}`,
    unapproved: false,
    added: 1,
    removed: 0,
    lines: [{ sign: '+', text: `- line ${i}` }],
  }));
  const { B, el, listeners, calls, flushTimers, document } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const go = Number(input.gitOffset) || 0;
      const gl = Number(input.gitLimit) || 10;
      const history = allHistory.slice(go, go + gl);
      return {
        target: 'me.md',
        total: 1,
        offset: 0,
        limit: Number(input.limit) || 10,
        statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
        lines: [acceptedLine],
        history,
        historyHasMore: go + gl < allHistory.length,
        hasMore: false,
      };
    }
    return {};
  });
  focusableMain(el, document);
  await B.ready;
  await B.openLearn('file', 'me.md');
  let html = el('#rmain').innerHTML;
  assert.equal(countButtons(html, 'data-learn-commit='), 10);
  assert.ok(html.includes('Xem thêm commit'));
  assert.ok(html.includes('Visible line'));
  assert.equal(html.includes('- line 0'), false);
  assert.ok(html.includes('data-learn-commit="sha0" aria-expanded="false"'));

  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  click({ learnCommit: 'sha0' });
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('data-learn-commit="sha0" aria-expanded="true"'));
  assert.ok(html.includes('- line 0'));

  click({ learnStatus: 'all' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const lq = el('#lq');
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'abc', selectionStart: 3 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  click({ learnMoreCommits: 'me.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const moreCall = calls.filter(c => c.name === 'learnFile').at(-1)!;
  assert.equal(moreCall.input.status, 'all');
  assert.equal(moreCall.input.q, 'abc');
  assert.equal(moreCall.input.offset, 0);
  assert.equal(moreCall.input.limit, 1);
  assert.equal(moreCall.input.gitOffset, 10);
  assert.equal(moreCall.input.gitLimit, 10);
  html = el('#rmain').innerHTML;
  assert.equal(countButtons(html, 'data-learn-commit='), 12);
  assert.ok(html.includes('Visible line'));
  assert.equal(html.includes('Xem thêm commit'), false);
  const active = /** @type {any} */ (document.activeElement);
  assert.notEqual(active, el('#rmain'), 'focus does not fall back to the top of the reader');
  assert.equal(active.dataset.learnCommit, 'sha10', 'focus lands on the first newly revealed commit');
});

test('stale pagination responses do not overwrite navigated or refiltered file views', async () => {
  const baseLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Rejected current', decision: { status: 'rejected' } };
  const staleMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Stale more line', decision: { status: 'accepted' } };
  const commits = Array.from({ length: 10 }, (_, i) => ({
    sha: `commit${i}`,
    shortSha: `commit${i}`,
    at: '2026-12-27T10:00:00Z',
    subject: `commit ${i}`,
    unapproved: false,
    added: 1,
    removed: 0,
    lines: [],
  }));
  const staleCommit = { ...commits[0], sha: 'stalecommit', shortSha: 'staleco', subject: 'Stale commit' };
  const deferred = () => {
    let resolve: (v: any) => void = () => {};
    let reject: (e: unknown) => void = () => {};
    const promise = new Promise<any>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const linesRequests: Array<ReturnType<typeof deferred>> = [];
  const commitsRequests: Array<ReturnType<typeof deferred>> = [];
  const response = (target: string, lines: unknown[], history: unknown[], extra: Record<string, unknown> = {}) => ({
    target,
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history,
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') {
      return { path: input.path, kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: 'Guide current body', truncated: false };
    }
    if (name === 'learnFile') {
      const target = String(input.target);
      if (target === 'me.md') {
        if (Number(input.offset) > 0) {
          const d = deferred();
          linesRequests.push(d);
          return d.promise;
        }
        if (Number(input.gitOffset) > 0) {
          const d = deferred();
          commitsRequests.push(d);
          return d.promise;
        }
        if (input.status === 'rejected') return response('me.md', [rejectedLine], []);
        return response('me.md', [baseLine], commits, { hasMore: true, historyHasMore: true });
      }
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(linesRequests.length, 1, 'more lines request is pending');
  await B.openFile('groups/alpha/guide.md');
  assert.ok(el('#rmain').innerHTML.includes('Guide current body'));
  linesRequests[0].resolve(response('me.md', [staleMore], []));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('Guide current body'));
  assert.equal(el('#rmain').innerHTML.includes('Stale more line'), false);

  await B.openLearn('file', 'me.md');
  click({ learnMoreCommits: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(commitsRequests.length, 1, 'more commits request is pending');
  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('Rejected current'));
  commitsRequests[0].resolve(response('me.md', [rejectedLine], [staleCommit]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('Rejected current'));
  assert.equal(el('#rmain').innerHTML.includes('Stale commit'), false);

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(linesRequests.length, 2, 'stale error request is pending');
  await B.openFile('groups/alpha/guide.md');
  linesRequests[1].reject(new Error('stale pagination error'));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('Guide current body'));
  assert.equal(el('#err').classList.contains('on'), false);
});

test('filter reload blocks pagination until settled so old accepted rows are never merged under the new filter', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Rejected fresh', decision: { status: 'rejected' } };
  const rejectedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Rejected more', decision: { status: 'rejected' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: 3, accepted: 1, rejected: 2, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: true,
    ...extra,
  });
  const filterReloads: Array<ReturnType<typeof makeDeferred>> = [];
  const moreRequests: Array<ReturnType<typeof makeDeferred>> = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.status === 'accepted') return response([acceptedLine]);
      if (Number(input.offset) > 0) {
        const d = makeDeferred();
        moreRequests.push(d);
        return d.promise;
      }
      const d = makeDeferred();
      filterReloads.push(d);
      return d.promise;
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  assert.equal(filterReloads.length, 1, 'filter reload is pending');
  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 0, 'pagination is blocked while the filter reload is pending');
  filterReloads[0].resolve(response([rejectedLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Rejected fresh'));
  assert.equal(html.includes('Accepted base'), false);

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 1, 'pagination resumes after the filter reload settles');
  moreRequests[0].resolve(response([rejectedMore], { offset: 1, limit: 20, hasMore: false }));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Rejected fresh'));
  assert.ok(html.includes('Rejected more'));
  assert.equal(html.includes('Accepted base'), false);
});

test('failed filter reload restores the loaded filter and keeps pagination on the loaded rows', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const acceptedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Accepted more', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-26', number: 4, title: 'Rejected fresh', decision: { status: 'rejected' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: 3,
    offset: 0,
    limit: 10,
    statusCounts: { all: 3, accepted: 2, rejected: 1, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: true,
    ...extra,
  });
  const filterReload = makeDeferred();
  const moreRequests: Array<{ input: JsonObject; deferred: ReturnType<typeof makeDeferred> }> = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.status === 'rejected') {
        if (Number(input.offset) > 0) return response([rejectedLine], { offset: 1, limit: 20, hasMore: false });
        return filterReload.promise;
      }
      if (Number(input.offset) > 0) {
        const d = makeDeferred();
        moreRequests.push({ input, deferred: d });
        return d.promise;
      }
      return response([acceptedLine]);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  filterReload.reject(new Error('filter reload failed'));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'old accepted row stays visible');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'loaded filter is restored');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'failed filter is not left selected');
  assert.equal(el('#err').classList.contains('on'), true, 'reload failure stays visible');

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 1, 'pagination resumes against the loaded rows');
  assert.equal(moreRequests[0].input.status, 'accepted', 'pagination uses the restored filter');
  moreRequests[0].deferred.resolve(response([acceptedMore], { offset: 1, limit: 20, hasMore: false }));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'));
  assert.ok(html.includes('Accepted more'));
  assert.equal(html.includes('Rejected fresh'), false, 'old accepted rows never merge with rejected rows');
});

test('stale pagination settling after a new filter re-enables the current Xem thêm button without dropping search focus', async () => {
  const baseLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const searchLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Search result line', decision: { status: 'accepted' } };
  const staleMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Stale page line', decision: { status: 'accepted' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const moreRequest = makeDeferred();
  const searchRequest = makeDeferred();
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.q === 'abc') return searchRequest.promise;
      if (Number(input.offset) > 0) return moreRequest.promise;
      return response([baseLine], { hasMore: true });
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  const rmain = el('#rmain');
  assert.equal(/data-learn-more="me\.md"[^>]*disabled/.test(rmain.innerHTML), false, 'pagination button starts enabled');

  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));
  assert.equal(/data-learn-more="me\.md"[^>]*disabled/.test(rmain.innerHTML), true, 'pagination button is disabled while busy');

  const lq = el('#lq');
  let focusedNow = false;
  const selections: number[] = [];
  (lq as any).focus = () => { focusedNow = true; };
  (lq as any).setSelectionRange = (a: number) => { selections.push(a); };
  const baseRender = B.render;
  let renders = 0;
  B.render = () => { renders += 1; focusedNow = false; baseRender(); };
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'abc', selectionStart: 3 } });
  flushTimers();
  searchRequest.resolve(response([searchLine], { hasMore: true }));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(rmain.innerHTML.includes('Search result line'));
  assert.equal(/data-learn-more="me\.md"[^>]*disabled/.test(rmain.innerHTML), true, 'new filter renders its button disabled while the stale page is still busy');
  assert.equal(focusedNow, true, 'search reload restores input focus');
  const settledRenders = renders;

  const controls: Array<{ disabled: boolean; removeAttribute(k: string): void }> = [];
  rmain.querySelectorAll = (sel: string) => {
    const attrMatch = sel.match(/\[(data-[a-z-]+)\]/);
    const attr = attrMatch ? attrMatch[1] : '';
    return [...rmain.innerHTML.matchAll(/<button\b[^>]*>/g)]
      .map(m => m[0])
      .filter(tag => attr && tag.includes(`${attr}=`) && /\bdisabled\b/.test(tag))
      .map(() => {
        const node = {
          disabled: true,
          removeAttribute: (k: string) => { if (k === 'disabled') node.disabled = false; },
        };
        controls.push(node);
        return node;
      });
  };

  moreRequest.resolve(response([staleMore], { offset: 1, limit: 20 }));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(renders, settledRenders, 'stale pagination does not replace the DOM');
  assert.equal(focusedNow, true, 'stale pagination keeps search input focus');
  assert.ok(controls.length > 0, 'stale settle updates the current pagination control');
  assert.equal(controls.some(n => n.disabled), false, 'Xem thêm button is enabled after the stale page settles');
  assert.deepEqual(selections, [3], 'search caret stays unchanged');
  const html = rmain.innerHTML;
  assert.ok(html.includes('Search result line'));
  assert.ok(html.includes('value="abc"'));
  assert.equal(html.includes('Stale page line'), false);
});

test('stale search reload resolving after navigation does not overwrite a reopened file', async () => {
  const response = (lines: unknown[]) => ({
    target: 'me.md',
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
  });
  const baseLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Base line', decision: { status: 'accepted' } };
  const freshLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Fresh reopened line', decision: { status: 'accepted' } };
  const staleLine = { ...makeDay().lines[0], day: '2026-12-27', number: 3, title: 'Stale search line', decision: { status: 'accepted' } };
  const searchRequest = makeDeferred();
  let reopened = false;
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') return { path: input.path, kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: 'Guide current body', truncated: false };
    if (name === 'learnFile') {
      if (input.q === 'needle') return searchRequest.promise;
      return response(reopened ? [freshLine] : [baseLine]);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'needle', selectionStart: 6 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await B.openFile('groups/alpha/guide.md');
  reopened = true;
  await B.openLearn('file', 'me.md');
  assert.ok(el('#rmain').innerHTML.includes('Fresh reopened line'));
  searchRequest.resolve(response([staleLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('Fresh reopened line'));
  assert.equal(html.includes('Stale search line'), false);
  assert.equal(html.includes('value="needle"'), false);
});

test('stale search reload rejecting after navigation does not fail, render or focus the new view', async () => {
  const response = {
    target: 'me.md',
    total: 1,
    offset: 0,
    limit: 10,
    statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
    lines: [{ ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Base line', decision: { status: 'accepted' } }],
    history: [],
    historyHasMore: false,
    hasMore: false,
  };
  const searchRequest = makeDeferred();
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') return { path: input.path, kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: 'Guide current body', truncated: false };
    if (name === 'learnFile') return input.q === 'needle' ? searchRequest.promise : response;
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const lq = el('#lq');
  const focused: string[] = [];
  (lq as any).focus = () => focused.push('lq');
  const baseRender = B.render;
  let renders = 0;
  B.render = () => { renders += 1; baseRender(); };
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'needle', selectionStart: 6 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await B.openFile('groups/alpha/guide.md');
  assert.ok(el('#rmain').innerHTML.includes('Guide current body'));
  const beforeRenders = renders;
  const beforeFocus = focused.length;
  searchRequest.reject(new Error('stale search failed'));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('Guide current body'));
  assert.equal(el('#err').classList.contains('on'), false);
  assert.equal(renders, beforeRenders, 'stale error does not render');
  assert.equal(focused.length, beforeFocus, 'stale error does not focus the search input');
});

test('stale pagination after a query change does not render or drop search input focus', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const searchLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Search result line', decision: { status: 'accepted' } };
  const staleMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Stale page line', decision: { status: 'accepted' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'me.md',
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const moreRequest = makeDeferred();
  const searchRequest = makeDeferred();
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.q === 'abc') return searchRequest.promise;
      if (Number(input.offset) > 0) return moreRequest.promise;
      return response([acceptedLine], { hasMore: true });
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });
  click({ learnMore: 'me.md' });
  await new Promise(r => setImmediate(r));

  const lq = el('#lq');
  let focusedNow = false;
  (lq as any).focus = () => { focusedNow = true; };
  const baseRender = B.render;
  let renders = 0;
  B.render = () => { renders += 1; focusedNow = false; baseRender(); };
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'abc', selectionStart: 3 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  searchRequest.resolve(response([searchLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(focusedNow, true, 'search reload restores input focus');
  const settledRenders = renders;

  moreRequest.resolve(response([staleMore], { offset: 1, limit: 20 }));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const html = el('#rmain').innerHTML;
  assert.equal(renders, settledRenders, 'stale pagination does not render');
  assert.equal(focusedNow, true, 'stale pagination keeps search input focus');
  assert.ok(html.includes('Search result line'));
  assert.ok(html.includes('value="abc"'));
  assert.equal(html.includes('Stale page line'), false);
});

test('switching status while a new file is opening does not mix filters or mislabel the loaded rows', async () => {
  const aAccepted = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'A accepted', decision: { status: 'accepted' } };
  const aRejected = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'A rejected', decision: { status: 'rejected' } };
  const bAccepted = { ...makeDay().lines[0], day: '2026-12-27', number: 3, title: 'B accepted', decision: { status: 'accepted' } };
  const bRejected = { ...makeDay().lines[0], day: '2026-12-27', number: 4, title: 'B rejected', decision: { status: 'rejected' } };
  const bAcceptedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 5, title: 'B accepted more', decision: { status: 'accepted' } };
  const response = (target: string, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target,
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const bOpen = makeDeferred();
  const fileRequests: JsonObject[] = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      fileRequests.push(input);
      const target = String(input.target);
      if (target === 'b.md' && Number(input.offset) === 0 && input.status === 'accepted' && input.q === '') return bOpen.promise;
      if (target === 'b.md') {
        if (input.status === 'rejected') return response('b.md', [bRejected], { offset: 1, limit: 20 });
        return response('b.md', [bAcceptedMore], { offset: 1, limit: 20 });
      }
      if (input.status === 'rejected') return response('a.md', [aRejected]);
      return response('a.md', [aAccepted]);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  const opening = B.openLearn('file', 'b.md');
  await new Promise(r => setImmediate(r));
  const beforeClicks = fileRequests.length;
  click({ learnStatus: 'rejected' });
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'needle', selectionStart: 6 } });
  await new Promise(r => setImmediate(r));
  assert.equal(fileRequests.length, beforeClicks, 'old file view cannot change the query while the new file is opening');

  bOpen.resolve(response('b.md', [bAccepted], { hasMore: true }));
  await opening;
  await new Promise(r => setImmediate(r));
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('B accepted'));
  assert.equal(html.includes('B rejected'), false);
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'loaded rows are described as accepted');
  assert.equal(html.includes('value="needle"'), false, 'stale search text from the old view does not survive navigation');

  click({ learnMore: 'b.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const moreCall = fileRequests.at(-1)!;
  assert.equal(moreCall.target, 'b.md');
  assert.equal(moreCall.status, 'accepted', 'pagination uses the filter of the visible rows');
  assert.equal(moreCall.q, '');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('B accepted'));
  assert.ok(html.includes('B accepted more'));
  assert.equal(html.includes('B rejected'), false, 'accepted rows never mix with rejected rows');
});

test('navigation failure during a pending filter reload restores the loaded filter and allows pagination', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const acceptedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 2, title: 'Accepted more', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 3, title: 'Rejected stale', decision: { status: 'rejected' } };
  const response = (target: string, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target,
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const filterReload = makeDeferred();
  const navFailure = makeDeferred();
  const moreRequests: JsonObject[] = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.target === 'b.md') return navFailure.promise;
      if (input.status === 'rejected') return filterReload.promise;
      if (Number(input.offset) > 0) {
        moreRequests.push(input);
        return response('a.md', [acceptedMore], { offset: 1, limit: 20 });
      }
      return response('a.md', [acceptedLine], { hasMore: true });
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  const opening = B.openLearn('file', 'b.md');
  await new Promise(r => setImmediate(r));
  navFailure.reject(new Error('navigation failed'));
  await opening;
  await new Promise(r => setImmediate(r));
  filterReload.resolve(response('a.md', [rejectedLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'visible accepted rows stay');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'restored chip describes the visible rows');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'rejected chip is not left selected');
  assert.equal(html.includes('Rejected stale'), false, 'stale filter response does not overwrite visible rows');
  assert.equal(el('#err').classList.contains('on'), true, 'navigation failure stays visible');

  click({ learnMore: 'a.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 1, 'pagination resumes on the visible accepted rows');
  assert.equal(moreRequests[0].status, 'accepted');
  assert.equal(moreRequests[0].q, '');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'));
  assert.ok(html.includes('Accepted more'));
  assert.equal(html.includes('Rejected stale'), false);
});

test('failed file open after expanding a row keeps rejected filter and rows consistent', async () => {
  const aAccepted = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'A accepted', decision: { status: 'accepted' } };
  const aRejected = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'A rejected', decision: { status: 'rejected' } };
  const aRejectedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'A rejected more', decision: { status: 'rejected' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'a.md',
    total: 3,
    offset: 0,
    limit: 10,
    statusCounts: { all: 3, accepted: 1, rejected: 2, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const bOpen = makeDeferred();
  const moreRequests: JsonObject[] = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.target === 'b.md') return bOpen.promise;
      if (input.status === 'rejected') {
        if (Number(input.offset) > 0) {
          moreRequests.push(input);
          return response([aRejectedMore], { offset: 1, limit: 20 });
        }
        return response([aRejected], { hasMore: true });
      }
      return response([aAccepted]);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('A rejected'));
  assert.ok(html.includes('data-learn-status="rejected" aria-pressed="true"'));

  const opening = B.openLearn('file', 'b.md');
  await new Promise(r => setImmediate(r));
  click({ learnToggle: '2026-12-27#2' });
  bOpen.reject(new Error('file open failed'));
  await opening;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('A rejected'), 'rejected rows stay visible');
  assert.equal(html.includes('A accepted'), false, 'accepted rows stay hidden');
  assert.ok(html.includes('data-learn-status="rejected" aria-pressed="true"'), 'rejected chip stays selected after failed open');
  assert.equal(html.includes('data-learn-status="accepted" aria-pressed="true"'), false, 'accepted chip is not left selected after failed open');
  assert.equal(el('#err').classList.contains('on'), true, 'open failure stays visible');

  click({ learnMore: 'a.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 1, 'pagination resumes on the visible rejected rows');
  assert.equal(moreRequests[0].status, 'rejected');
  assert.equal(moreRequests[0].q, '');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('A rejected'));
  assert.ok(html.includes('A rejected more'));
  assert.equal(html.includes('A accepted'), false);
});

test('row expand during a failed file open over a pending filter reload keeps the loaded filter', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const acceptedMore = { ...makeDay().lines[0], day: '2026-12-26', number: 2, title: 'Accepted more', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 3, title: 'Rejected stale', decision: { status: 'rejected' } };
  const response = (target: string, lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target,
    total: lines.length,
    offset: 0,
    limit: 10,
    statusCounts: { all: lines.length, accepted: lines.length, rejected: 0, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const filterReload = makeDeferred();
  const bOpen = makeDeferred();
  const moreRequests: JsonObject[] = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.target === 'b.md') return bOpen.promise;
      if (input.status === 'rejected') return filterReload.promise;
      if (Number(input.offset) > 0) {
        moreRequests.push(input);
        return response('a.md', [acceptedLine, acceptedMore], { offset: 1, limit: 20 });
      }
      return response('a.md', [acceptedLine], { hasMore: true });
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  const opening = B.openLearn('file', 'b.md');
  await new Promise(r => setImmediate(r));
  click({ learnToggle: '2026-12-27#1' });
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible while the new file opens');
  assert.equal(html.includes('Rejected stale'), false, 'rejected rows never appear under the old view');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'render during navigation shows the loaded chip');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'pending filter chip does not cover loaded rows');

  bOpen.reject(new Error('file open failed'));
  await opening;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible after failed open');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'accepted chip stays selected after failed open');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'rejected chip is not left selected after failed open');
  assert.equal(el('#err').classList.contains('on'), true, 'open failure stays visible');

  click({ learnMore: 'a.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(moreRequests.length, 1, 'pagination resumes on the visible accepted rows');
  assert.equal(moreRequests[0].status, 'accepted');
  assert.equal(moreRequests[0].q, '');
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'));
  assert.ok(html.includes('Accepted more'));
  assert.equal(html.includes('Rejected stale'), false);
  filterReload.resolve(response('a.md', [rejectedLine]));
  await new Promise(r => setImmediate(r));
  assert.equal(el('#rmain').innerHTML.includes('Rejected stale'), false, 'stale filter response does not overwrite visible rows');
});

test('day open over a pending filter reload never shows the rejected chip over accepted rows', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Rejected stale', decision: { status: 'rejected' } };
  const dayLine = { ...makeDay().lines[0], day: '2026-12-26', number: 3, title: 'Day card title', decision: { status: 'waiting' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'a.md',
    total: 2,
    offset: 0,
    limit: 10,
    statusCounts: { all: 2, accepted: 1, rejected: 1, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const filterReload = makeDeferred();
  const dayOpens: Array<ReturnType<typeof makeDeferred>> = [];
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      if (input.status === 'rejected') return filterReload.promise;
      return response([acceptedLine]);
    }
    if (name === 'learnDay') {
      const d = makeDeferred();
      dayOpens.push(d);
      return d.promise;
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  const dayOpening = B.openLearn('day', '2026-12-25');
  await new Promise(r => setImmediate(r));
  assert.equal(dayOpens.length, 1, 'day open is pending');

  click({ learnToggle: '2026-12-27#1' });
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible while the day opens');
  assert.equal(html.includes('Rejected stale'), false, 'rejected rows never appear under the old view');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'render during day open shows the loaded chip');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'pending filter chip does not cover loaded rows');

  dayOpens[0].reject(new Error('day open failed'));
  await dayOpening;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible after failed day open');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'accepted chip stays selected after failed day open');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'rejected chip is not left selected after failed day open');
  assert.equal(el('#err').classList.contains('on'), true, 'day open failure stays visible');

  const dayOpening2 = B.openLearn('day', '2026-12-26');
  await new Promise(r => setImmediate(r));
  assert.equal(dayOpens.length, 2, 'second day open is pending');
  dayOpens[1].resolve(makeDay({ day: '2026-12-26', count: 1, waiting: 1, recommendedCount: 0, lines: [dayLine] }));
  await dayOpening2;
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(el('#rlabel').textContent.includes('26/12/2026'), 'day view label renders');
  assert.ok(html.includes('Day card title'), 'day view content renders');
  assert.equal(html.includes('Accepted base'), false, 'file view rows are replaced by the day view');
  assert.equal(el('#err').classList.contains('on'), false, 'successful day open clears the error');

  filterReload.resolve(response([rejectedLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Day card title'), 'stale filter response does not overwrite the day view');
  assert.equal(html.includes('Rejected stale'), false);
});

test('bank file open over a pending filter reload never shows the rejected chip over accepted rows', async () => {
  const acceptedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Accepted base', decision: { status: 'accepted' } };
  const rejectedLine = { ...makeDay().lines[0], day: '2026-12-27', number: 2, title: 'Rejected stale', decision: { status: 'rejected' } };
  const response = (lines: unknown[], extra: Record<string, unknown> = {}) => ({
    target: 'a.md',
    total: 2,
    offset: 0,
    limit: 10,
    statusCounts: { all: 2, accepted: 1, rejected: 1, waiting: 0 },
    lines,
    history: [],
    historyHasMore: false,
    hasMore: false,
    ...extra,
  });
  const filterReload = makeDeferred();
  const bankOpen = makeDeferred();
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') {
      if (input.path === 'groups/alpha/guide.md') return bankOpen.promise;
      return { path: input.path, kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: 'Guide body', truncated: false };
    }
    if (name === 'learnFile') {
      if (input.status === 'rejected') return filterReload.promise;
      return response([acceptedLine]);
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'a.md');
  const click = (dataset: Record<string, string>) => fireClick(listeners, { target: { closest: () => ({ dataset, matches: () => false }) } });

  click({ learnStatus: 'rejected' });
  await new Promise(r => setImmediate(r));
  const opening = B.openFile('groups/alpha/guide.md');
  await new Promise(r => setImmediate(r));

  click({ learnToggle: '2026-12-27#1' });
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible while the bank file opens');
  assert.equal(html.includes('Rejected stale'), false, 'rejected rows never appear under the old view');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'render during bank open shows the loaded chip');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'pending filter chip does not cover loaded rows');

  bankOpen.reject(new Error('bank open failed'));
  await opening;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'accepted rows stay visible after failed bank open');
  assert.equal(html.includes('Rejected stale'), false, 'rejected rows stay hidden after failed bank open');
  assert.ok(html.includes('data-learn-status="accepted" aria-pressed="true"'), 'accepted chip stays selected after failed bank open');
  assert.equal(html.includes('data-learn-status="rejected" aria-pressed="true"'), false, 'rejected chip is not left selected after failed bank open');
  assert.equal(el('#err').classList.contains('on'), true, 'bank open failure stays visible');

  filterReload.resolve(response([rejectedLine]));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('Accepted base'), 'visible accepted rows stay');
  assert.equal(html.includes('Rejected stale'), false, 'stale filter response does not overwrite visible rows');
});

test('file view history marks trailer/root/countsOnly rows, keeps diffs collapsed until expanded, and escapes XSS', async () => {
  const { B } = loadReader();
  await B.ready;
  const history = [
    { sha: 'learnsha', shortSha: 'learnsh', at: '2026-12-28T10:00:00Z', subject: 'learn apply', unapproved: false, learn: true, added: 1, removed: 0, lines: [{ sign: '+', text: '- Learn line' }] },
    { sha: 'unappsha', shortSha: 'unappsh', at: '2026-12-27T10:00:00Z', subject: 'manual edit', unapproved: true, added: 3, removed: 2, lines: [{ sign: '+', text: '- Manual line' }] },
    { sha: 'rootsha', shortSha: 'rootsha', at: '2026-12-26T10:00:00Z', subject: 'init', unapproved: false, root: true, added: 65, removed: 0, lines: [] },
    { sha: 'oldsha', shortSha: 'oldsha', at: '2026-12-25T10:00:00Z', subject: 'old', unapproved: false, countsOnly: true, added: 20, removed: 12, lines: [] },
  ];
  const data = {
    target: 'me.md',
    total: 1,
    offset: 0,
    limit: 10,
    statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
    lines: [{ ...makeDay().lines[0], title: '<script>alert(1)</script>', decision: { status: 'accepted' } }],
    history,
    historyHasMore: true,
    hasMore: false,
  };
  let html = B.learnFileHtml(data, { expanded: new Set(), expandedCommits: new Set(), status: 'accepted', q: '', openMonths: new Set() });
  assert.ok(html.includes('Từ tab Học'));
  assert.ok(html.includes('Sửa ngoài tab Học'));
  assert.equal(countButtons(html, '<span class="tag src">Từ tab Học</span>'), 1);
  assert.equal(countButtons(html, '<span class="tag wait">Sửa ngoài tab Học</span>'), 1);
  assert.ok(html.includes('<span class="stat-add num">+3</span> <span class="stat-del num">-2</span>'));
  assert.ok(html.includes('+65 / -0 dòng (khởi tạo bank)'));
  assert.equal(html.includes('data-learn-commit="rootsha"'), false);
  assert.ok(html.includes('data-learn-commit="unappsha" aria-expanded="false"'));
  assert.ok(html.includes('+20 / -12 dòng (trước ngày học đầu tiên)'));
  assert.ok(html.includes('Xem thêm commit'));
  assert.equal(html.includes('- Manual line'), false);
  assert.equal(/<script>alert\(1\)<\/script>/i.test(html), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  html = B.learnFileHtml(data, { expanded: new Set(), expandedCommits: new Set(['unappsha']), status: 'accepted', q: '', openMonths: new Set() });
  assert.ok(html.includes('data-learn-commit="unappsha" aria-expanded="true"'));
  assert.ok(html.includes('- Manual line'));
});

test('day view toggles decided lines by day#number string keys', async () => {
  const dayData = makeDay({
    state: 'done',
    waiting: 0,
    recommendedCount: 0,
    lines: [
      { ...makeDay().lines[1], number: 2, decision: { status: 'rejected', reason: 'not needed' } },
    ],
  });
  const { B, el, listeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return dayData;
    return {};
  });
  await B.ready;
  await B.openLearn('day', '2026-12-25');
  let html = el('#rmain').innerHTML;
  assert.ok(html.includes('data-learn-toggle="2026-12-25#2" aria-expanded="false"'));
  fireClick(listeners, { target: { closest: () => ({ dataset: { learnToggle: '2026-12-25#2' }, matches: () => false }) } });
  html = el('#rmain').innerHTML;
  assert.ok(html.includes('data-learn-toggle="2026-12-25#2" aria-expanded="true"'));
  assert.ok(html.includes('Không xóa log prod'));
  assert.ok(html.includes('not needed'));
});

test('learn-reader bulk suggestion button breaks down accept and reject counts', async () => {
  const { B } = loadReader();
  await B.ready;
  const both = makeDay({
    recommendedCount: 3,
    lines: [
      { ...makeDay().lines[0], number: 1, recommendation: 'accept' },
      { ...makeDay().lines[0], number: 2, recommendation: 'accept' },
      { ...makeDay().lines[0], number: 3, recommendation: 'reject' },
    ],
  });
  assert.ok(B.learnDayHtml(both, { expanded: new Set(), busy: false }).includes('Làm theo gợi ý (2 nhận · 1 bỏ)'));

  const rejOnly = makeDay({
    recommendedCount: 1,
    lines: [{ ...makeDay().lines[0], number: 1, recommendation: 'reject' }],
  });
  assert.ok(B.learnDayHtml(rejOnly, { expanded: new Set(), busy: false }).includes('Làm theo gợi ý (1 bỏ)'));
});

test('learn-reader file view offers Mở file gốc and clickable Ghi vào targets', async () => {
  const { B } = loadReader();
  await B.ready;
  const fileHtml = B.learnFileHtml({
    target: 'groups/alpha/howto/deploy.md',
    total: 1,
    offset: 0,
    limit: 10,
    statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
    lines: [makeDay().lines[0]],
    history: [],
    historyHasMore: false,
    hasMore: false,
  }, { expanded: new Set(), busy: false });
  assert.ok(fileHtml.includes('id="lq-results"'));
  assert.ok(fileHtml.includes('data-f="groups/alpha/howto/deploy.md">Mở file gốc</button>'));

  const dayHtml = B.learnDayHtml(makeDay(), { expanded: new Set(), busy: false });
  assert.ok(dayHtml.includes('<button class="open" data-f="groups/alpha/howto/deploy.md">groups/alpha/howto/deploy.md</button>'));
  assert.ok(dayHtml.includes('data-learn-key="2026-12-25#1"'));
});

test('reader deep-link bank.learn with number auto-expands decided proposal and adds jump-hi', async () => {
  const dayData = makeDay({
    waiting: 0,
    state: 'done',
    recommendedCount: 0,
    lines: [{ ...makeDay().lines[1], number: 2, decision: { status: 'accepted' } }],
  });
  const { B, el, pluginListeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return dayData;
    return {};
  });
  await B.ready;
  const jumped: string[] = [];
  const addedClasses: string[] = [];
  (el('#rmain') as any).querySelector = (sel: string) => {
    if (sel === '[data-learn-key="2026-12-25#2"]') {
      return {
        scrollIntoView: () => jumped.push(sel),
        classList: { add: (c: string) => addedClasses.push(c), remove() {} },
      };
    }
    return null;
  };
  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'j1', number: 2 });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('data-learn-toggle="2026-12-25#2" aria-expanded="true"'));
  assert.deepEqual(jumped, ['[data-learn-key="2026-12-25#2"]']);
  assert.deepEqual(addedClasses, ['jump-hi']);
});

test('reader #lq search skips IME composition and updates #lq-results in place without rerendering #lq', async () => {
  const hits: string[] = [];
  const line = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Matched row', decision: { status: 'accepted' } };
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      hits.push(String(input.q || ''));
      return {
        target: 'me.md',
        total: 1,
        offset: 0,
        limit: 10,
        statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
        lines: [line],
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  hits.length = 0;

  const box = { innerHTML: '' };
  (el('#rmain') as any).querySelector = (sel: string) => (sel === '#lq-results' ? box : null);
  let renders = 0;
  const origRender = B.render;
  B.render = () => { renders += 1; origRender(); };

  listeners.get('compositionstart')[0]({ target: { id: 'lq', value: 'v' } });
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'vi', selectionStart: 2 } });
  flushTimers();
  assert.deepEqual(hits, [], 'does not trigger search while composing');

  listeners.get('compositionend')[0]({ target: { id: 'lq', value: 'việt', selectionStart: 4 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(hits, ['việt']);
  assert.equal(renders, 0, 'does not replace #rmain innerHTML when #lq-results exists');
  assert.ok(box.innerHTML.includes('Matched row'));
});

test('jumping to a waiting proposal on the already-open day resets an active group filter pill', async () => {
  const day = makeWaitingDay();
  const { B, el, listeners, pluginListeners } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return day;
    return {};
  });
  await B.ready;
  await B.openLearn('day', day.day);

  const pill = { dataset: { learnFilter: 'beta' }, matches: () => false };
  fireClick(listeners, { target: { closest: (selector?: string) => (selector === '[data-learn-filter]' ? pill : null) } });
  assert.equal(el('#rmain').innerHTML.includes('data-learn-key="2026-12-26#1"'), false);

  const jumped: string[] = [];
  const addedClasses: string[] = [];
  (el('#rmain') as any).querySelector = (sel: string) => {
    jumped.push(sel);
    return {
      scrollIntoView() {},
      classList: { add: (c: string) => addedClasses.push(c), remove() {} },
    };
  };
  pluginListeners.get('bank.learn')!({ mode: 'day', key: day.day, id: 'j-filter', number: 1 });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rmain').innerHTML.includes('data-learn-key="2026-12-26#1"'));
  assert.ok(el('#rmain').innerHTML.includes('data-learn-filter="__all__" aria-pressed="true"'));
  assert.deepEqual(jumped, ['[data-learn-key="2026-12-26#1"]']);
  assert.deepEqual(addedClasses, ['jump-hi']);
});

test('reader resets IME composition state when switching out of Học > Theo file so search works on return', async () => {
  const hits: string[] = [];
  const line = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Matched row', decision: { status: 'accepted' } };
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay();
    if (name === 'learnFile') {
      hits.push(String(input.q || ''));
      return {
        target: String(input.target || 'me.md'),
        total: 1,
        offset: 0,
        limit: 10,
        statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
        lines: [line],
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    if (name === 'file') return { path: String(input.path), kind: 'me', group: '', repo: '', name: 'me.md', format: 'md', title: 'Me', summary: '', invalidAt: '', date: '', body: 'hi', truncated: false, raw: 'hi', rawTruncated: false };
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');

  listeners.get('compositionstart')[0]({ target: { id: 'lq', value: 'v' } });
  await B.openLearn('day', makeDay().day);
  await B.openLearn('file', 'me.md');
  hits.length = 0;

  const box = { innerHTML: '' };
  (el('#rmain') as any).querySelector = (sel: string) => (sel === '#lq-results' ? box : null);
  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'pid', selectionStart: 3 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(hits, ['pid']);
});

test('reader updates Học > Theo file header proposal count on in-place filter, clear, and zero results', async () => {
  const line = { ...makeDay().lines[0], day: '2026-12-27', number: 1, title: 'Matched row', decision: { status: 'accepted' } };
  const { B, el, listeners, flushTimers } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnFile') {
      const q = String(input.q || '');
      const count = q === 'none' ? 0 : q === 'one' ? 1 : 3;
      return {
        target: 'me.md',
        total: count,
        offset: 0,
        limit: 10,
        statusCounts: { all: count, accepted: count, rejected: 0, waiting: 0 },
        lines: count > 0 ? [line] : [],
        history: [],
        historyHasMore: false,
        hasMore: false,
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'me.md');
  assert.ok(el('#rmain').innerHTML.includes('3 đề xuất'));

  const box = { innerHTML: '' };
  const headerCount = { textContent: '3 đề xuất' };
  (el('#rmain') as any).querySelector = (sel: string) => {
    if (sel === '#lq-results') return box;
    if (sel === '[data-learn-total]' || sel === '.lh .soft.num') return headerCount;
    return null;
  };

  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'one', selectionStart: 3 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(headerCount.textContent, '1 đề xuất');

  listeners.get('input').at(-1)!({ target: { id: 'lq', value: 'none', selectionStart: 4 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(headerCount.textContent, '0 đề xuất');

  listeners.get('input').at(-1)!({ target: { id: 'lq', value: '', selectionStart: 0 } });
  flushTimers();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(headerCount.textContent, '3 đề xuất');
});

test('global card lists source groups once first-seen, escapes names, and leaves group-scoped cards unchanged', async () => {
  const { B } = loadReader();
  await B.ready;
  const repeated = [
    { group: 'beta', target: 'me.md', before: '', text: '- Same write' },
    { group: 'alpha', target: 'me.md', before: '', text: '- Same write' },
    { group: 'beta', target: 'me.md', before: '', text: '- Same write' },
  ];
  const escaped = [
    { group: '<img src=x>', target: 'me.md', before: '', text: 'Y' },
    { group: 'team_one', target: 'me.md', before: '', text: 'Y' },
  ];
  const colliding = [
    { group: 'alpha-one', target: 'me.md', before: '', text: '- Shared' },
    { group: 'alpha_one', target: 'me.md', before: '', text: '- Shared' },
  ];
  const lines = [
    makeGlobalLine(1, repeated, { edits: [repeated[0]] }),
    makeGlobalLine(2, escaped, { edits: [escaped[0]] }),
    makeGlobalLine(3, colliding, { edits: [colliding[0]] }),
    makeScopedLine(4, 'groups/alpha/howto/deploy.md', 'alpha', '- Scoped rule'),
  ];
  const html = B.learnDayHtml(makeDay({ count: 4, waiting: 4, recommendedCount: 0, lines }), { expanded: new Set(), busy: false });

  assert.equal(countButtons(html, '<dt>Nhóm đề xuất</dt>'), 3);
  assert.ok(html.includes('<dt>Nhóm đề xuất</dt><dd>Beta, Alpha</dd>'));
  assert.ok(html.includes('<dt>Nhóm đề xuất</dt><dd>&lt;img src=x&gt;, Team one</dd>'));
  assert.equal(html.includes('<img'), false);
  assert.ok(html.includes('<dt>Nhóm đề xuất</dt><dd>alpha-one, alpha_one</dd>'));

  const repeatedCard = cardSlice(html, '2026-12-25#1', '2026-12-25#2');
  assert.ok(repeatedCard.includes('<dl class="f"><dt>Nhóm đề xuất</dt><dd>Beta, Alpha</dd>'));
  assert.equal(countButtons(repeatedCard, '<div class="tgt">'), 1);
  assert.equal(repeatedCard.split('<div class="add">+ - Same write</div>').length - 1, 1);

  const escapedCard = cardSlice(html, '2026-12-25#2', '2026-12-25#3');
  assert.equal(countButtons(escapedCard, '<div class="tgt">'), 1);
  assert.equal(escapedCard.split('<div class="add">+ Y</div>').length - 1, 1);

  const collidingCard = cardSlice(html, '2026-12-25#3');
  assert.equal(countButtons(collidingCard, '<div class="tgt">'), 1);
  assert.equal(collidingCard.split('<div class="add">+ - Shared</div>').length - 1, 1);

  const scopedCard = cardSlice(html, '2026-12-25#4', '2026-12-25#1');
  assert.equal(scopedCard.includes('Nhóm đề xuất'), false);
  assert.equal(countButtons(scopedCard, '<div class="tgt">'), 1);
  assert.ok(scopedCard.includes('<dt>Ghi vào</dt><dd><div class="tgt"><button class="open" data-f="groups/alpha/howto/deploy.md">groups/alpha/howto/deploy.md</button><div class="dif"><div class="add">+ - Scoped rule</div></div></div></dd>'));
});

test('global card renders deduped write previews while keeping distinct edits, deletes and evidence rows', async () => {
  const { B } = loadReader();
  await B.ready;
  const leadingDash = [
    { group: 'alpha', target: 'me.md', before: '', text: '- Same rule' },
    { group: 'beta', target: 'me.md', before: '', text: 'Same rule' },
    { group: 'gamma', target: 'me.md', before: '', text: '- Other rule' },
  ];
  const distinct = [
    { group: 'alpha', target: 'me.md', before: '', text: '- First edit' },
    { group: 'beta', target: 'me.md', before: '', text: '- Second edit' },
    { group: 'alpha', target: 'me.md', before: '- Old line', text: '- First edit' },
  ];
  const deleteTarget = { group: 'alpha', target: 'me.md', before: 'unused', text: 'Rule' };
  const repeatedDelete = [
    { group: 'alpha', target: 'me.md', before: '', text: '- Same' },
    { group: 'beta', target: 'me.md', before: '', text: '- Same' },
    { group: 'gamma', target: 'me.md', before: '', text: '- Same' },
  ];
  const lines = [
    makeGlobalLine(1, leadingDash, { edits: [leadingDash[0], leadingDash[2]] }),
    makeGlobalLine(2, distinct, { edits: distinct, evidenceIds: ['ev-1', 'ev-2'] }),
    makeGlobalLine(3, [deleteTarget], { op: 'delete', edits: [deleteTarget] }),
    makeGlobalLine(4, repeatedDelete, { op: 'delete', edits: [repeatedDelete[0]] }),
  ];
  const html = B.learnDayHtml(makeDay({ count: 4, waiting: 4, recommendedCount: 0, lines }), { expanded: new Set(), busy: false });

  const deduped = cardSlice(html, '2026-12-25#1', '2026-12-25#2');
  assert.equal(countButtons(deduped, '<div class="tgt">'), 2);
  assert.equal(deduped.split('<div class="add">+ - Same rule</div>').length - 1, 1);
  assert.ok(deduped.includes('<div class="add">+ - Other rule</div>'));
  assert.ok(deduped.includes('<dt>Nhóm đề xuất</dt><dd>Alpha, Beta, Gamma</dd>'));

  const distinctCard = cardSlice(html, '2026-12-25#2', '2026-12-25#3');
  assert.ok(distinctCard.includes('<dt>Nhóm đề xuất</dt><dd>Alpha, Beta</dd>'));
  assert.equal(countButtons(distinctCard, '<div class="tgt">'), 3);
  assert.equal(distinctCard.split('<div class="add">+ - First edit</div>').length - 1, 2);
  assert.ok(distinctCard.includes('<div class="del">- - Old line</div>'));
  assert.ok(distinctCard.includes('<div class="add">+ - Second edit</div>'));
  assert.equal(distinctCard.includes('Bằng chứng'), false);
  assert.equal(distinctCard.includes('ev-1'), false);
  assert.equal(distinctCard.includes('ev-2'), false);

  const deleteCard = cardSlice(html, '2026-12-25#3', '2026-12-25#4');
  assert.ok(deleteCard.includes('<div class="del">- unused</div>'));
  assert.ok(deleteCard.includes('<div class="add">+ Rule</div>'));
  assert.equal(deleteCard.includes('<div class="del">- - Rule</div>'), false);

  const repeatedCard = cardSlice(html, '2026-12-25#4');
  assert.equal(countButtons(repeatedCard, '<div class="tgt">'), 1);
  assert.equal(repeatedCard.split('<div class="add">+ - Same</div>').length - 1, 1);
  assert.ok(repeatedCard.includes('<dt>Nhóm đề xuất</dt><dd>Alpha, Beta, Gamma</dd>'));
});

test('decided rows and the file view show the Nhóm đề xuất row once and count distinct destination files', async () => {
  const { B } = loadReader();
  await B.ready;
  const key = '2026-12-25#1';
  const globalTarget = { group: 'alpha', target: 'me.md', before: '', text: '- Shared' };
  const globalDecided = makeGlobalLine(1, [globalTarget], { decision: { status: 'accepted' }, edits: [globalTarget] });
  const multiScoped = {
    ...makeScopedLine(2, 'groups/alpha/howto/deploy.md', 'alpha', '- One'),
    decision: { status: 'accepted' },
    targets: [
      { target: 'groups/alpha/howto/deploy.md', group: 'alpha', before: '', text: '- One' },
      { target: 'groups/alpha/guide.md', group: 'alpha', before: '', text: '- Two' },
    ],
  };
  const dayHtml = B.learnDayHtml(makeDay({ state: 'done', count: 2, waiting: 0, recommendedCount: 0, lines: [globalDecided, multiScoped] }), { expanded: new Set([key, '2026-12-25#2']), busy: false });

  assert.equal(countButtons(dayHtml, '<dt>Nhóm đề xuất</dt>'), 1);
  assert.equal(countButtons(dayHtml, '<div class="tgt">'), 3);
  assert.ok(dayHtml.includes('<span class="num soft">1 file</span>'));
  assert.ok(dayHtml.includes('<span class="num soft">2 file</span>'));

  const fileHtml = B.learnFileHtml({
    target: 'me.md',
    total: 1,
    offset: 0,
    limit: 10,
    statusCounts: { all: 1, accepted: 1, rejected: 0, waiting: 0 },
    lines: [globalDecided],
    history: [],
    historyHasMore: false,
    hasMore: false,
  }, { expanded: new Set([key]), busy: false });

  assert.equal(countButtons(fileHtml, '<dt>Nhóm đề xuất</dt>'), 1);
  assert.equal(countButtons(fileHtml, '<div class="tgt">'), 1);
  assert.ok(fileHtml.includes('<span class="num soft">1 file</span>'));
});

test('group-scoped card renders the deduplicated edits so the card matches what Nhận writes', async () => {
  const { B } = loadReader();
  await B.ready;
  const targets = [
    { target: 'groups/alpha/guide.md', group: 'alpha', before: 'unused', text: '- Same rule' },
    { target: 'groups/alpha/guide.md', group: 'alpha', before: 'unused', text: '- Same rule' },
  ];
  const scoped = {
    ...makeScopedLine(1, 'groups/alpha/guide.md', 'alpha', '- Same rule'),
    decision: { status: 'accepted' },
    targets,
    edits: [targets[0]],
  };
  const html = B.learnDayHtml(makeDay({ state: 'done', count: 1, waiting: 0, recommendedCount: 0, lines: [scoped] }), { expanded: new Set(['2026-12-25#1']), busy: false });

  assert.equal(countButtons(html, '<div class="tgt">'), 1);
  assert.equal(html.split('<div class="del">- unused</div>').length - 1, 1);
  assert.equal(html.split('<div class="add">+ - Same rule</div>').length - 1, 1);
  assert.ok(html.includes('<span class="num soft">1 file</span>'));
});

test('group-scoped card counts distinct destination files of the rendered edits', async () => {
  const { B } = loadReader();
  await B.ready;
  const targets = [
    { target: 'groups/alpha/guide.md', group: 'alpha', before: '', text: '- One' },
    { target: 'groups/alpha/guide.md', group: 'beta', before: '', text: '- Two' },
  ];
  const scoped = {
    ...makeScopedLine(1, 'groups/alpha/guide.md', 'alpha', '- One'),
    decision: { status: 'accepted' },
    targets,
    edits: targets,
  };
  const html = B.learnDayHtml(makeDay({ state: 'done', count: 1, waiting: 0, recommendedCount: 0, lines: [scoped] }), { expanded: new Set(['2026-12-25#1']), busy: false });

  assert.equal(countButtons(html, '<div class="tgt">'), 2);
  assert.ok(html.includes('<span class="num soft">1 file</span>'));
});

test('accepted, rejected and missing-line cards show stored edits in Ghi vào', async () => {
  const { B } = loadReader();
  await B.ready;
  const acceptedTargets = [
    { group: 'alpha', target: 'me.md', before: '', text: '- Shared' },
    { group: 'beta', target: 'me.md', before: '', text: '- Shared' },
  ];
  const acceptedHtml = B.learnDayHtml(makeDay({
    state: 'done',
    count: 1,
    waiting: 0,
    recommendedCount: 0,
    lines: [makeGlobalLine(1, acceptedTargets, { decision: { status: 'accepted' }, edits: [acceptedTargets[0]] })],
  }), { expanded: new Set(['2026-12-25#1']), busy: false });
  assert.equal(countButtons(acceptedHtml, '<div class="tgt">'), 1);
  assert.equal(acceptedHtml.split('<div class="add">+ - Shared</div>').length - 1, 1);
  assert.ok(acceptedHtml.includes('<dt>Nhóm đề xuất</dt><dd>Alpha, Beta</dd>'));

  const rejectedTarget = { group: 'alpha', target: 'me.md', before: '', text: '- Existing' };
  const rejectedHtml = B.learnDayHtml(makeDay({
    state: 'done',
    count: 1,
    waiting: 0,
    recommendedCount: 0,
    lines: [makeGlobalLine(1, [rejectedTarget], { decision: { status: 'rejected' }, edits: [rejectedTarget] })],
  }), { expanded: new Set(['2026-12-25#1']), busy: false });
  assert.ok(rejectedHtml.includes('<dt>Ghi vào</dt><dd><div class="tgt"><button class="open" data-f="me.md">me.md</button><div class="dif"><div class="add">+ - Existing</div></div></div></dd>'));

  const missingTarget = { group: 'alpha', target: 'me.md', before: 'Missing', text: 'New' };
  const missingHtml = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [makeGlobalLine(1, [missingTarget], { op: 'edit', edits: [missingTarget] })],
  }), { expanded: new Set(), busy: false });
  assert.ok(missingHtml.includes('<div class="del">- Missing</div>'));
  assert.ok(missingHtml.includes('<div class="add">+ New</div>'));
});

test('card shows each distinct owner message once from real merged sources', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const wordsA = 'Words from session one';
  const wordsB = 'Different words from session two';
  const bankDir = tmp('hoc-m1-');
  const evA = storeEvidence(bankDir, 'claude:s1:e1', { msg: wordsA, before: '' });
  const evB = storeEvidence(bankDir, 'claude:s2:e2', { msg: wordsB, before: '' });
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'alpha', target: 'me.md', before: '', text: '- Use the API', ownerWords: '', agentReply: '' }],
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: evA }],
  }], { bank: bankDir });
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'beta', target: 'me.md', before: '', text: '- Use the API', ownerWords: '', agentReply: '' }],
    sources: [{ sourceId: 'claude:s2:e2', evidenceRef: evB }],
  }], { bank: bankDir });
  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.lines.length, 1);
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.equal(html.split(wordsA).length - 1, 1);
  assert.equal(html.split(wordsB).length - 1, 1);

  const dupBank = tmp('hoc-m1-dup-');
  const evC = storeEvidence(dupBank, 'claude:s3:e3', { msg: wordsA, before: '' });
  const evD = storeEvidence(dupBank, 'claude:s4:e4', { msg: wordsA, before: '' });
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'alpha', target: 'me.md', before: '', text: '- Use the API', ownerWords: '', agentReply: '' }],
    sources: [{ sourceId: 'claude:s3:e3', evidenceRef: evC }],
  }], { bank: dupBank });
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'beta', target: 'me.md', before: '', text: '- Use the API', ownerWords: '', agentReply: '' }],
    sources: [{ sourceId: 'claude:s4:e4', evidenceRef: evD }],
  }], { bank: dupBank });
  const dupData = learnDay({ day }, { bank: dupBank });
  const dupHtml = B.learnDayHtml(dupData, { expanded: new Set(), busy: false });
  assert.equal(dupHtml.split(wordsA).length - 1, 1);
});

test('card shows every evidence quote once whichever targets and sources carry one', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const quotes = ['First quote', 'Second quote', 'Third quote'];
  const quoted = { group: 'alpha', target: 'me.md', text: '- Use the API', ownerWords: quotes[0] };
  const cases: Array<Record<string, unknown>> = [
    { targets: [quoted] },
    { targets: [{ ...quoted, agentReply: 'Reply' }] },
    { targets: [quoted, { ...quoted, group: 'beta', ownerWords: quotes[1] }] },
    { targets: [quoted, { ...quoted, group: 'beta', ownerWords: '' }] },
    { targets: [{ ...quoted, ownerWords: '' }] },
    { targets: [{ ...quoted, ownerWords: '' }], sources: [{ sourceId: 'inbox:1', ownerWords: quotes[0] }] },
  ];
  for (const item of cases) {
    const bankDir = tmp('hoc-quotes-');
    const evidenceIds = quotes.map((msg, i) => storeEvidence(bankDir, `claude:s${i}:e${i}`, { msg, before: '' }));
    recordProposalsWithRefs(day, [{ op: 'add', ...item, evidenceIds }], { bank: bankDir });
    const data = learnDay({ day }, { bank: bankDir });
    assert.equal(data.lines.length, 1);
    const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
    assert.deepEqual(quotes.map(q => html.split(q).length - 1), [1, 1, 1]);
    assert.equal(learnFile({ target: 'me.md', q: 'third quote' }, { bank: bankDir }).total, 1);
  }
});

test('card does not repeat an evidence quote whose carried copy was redacted', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const bankDir = tmp('hoc-quotes-redacted-');
  const msg = `Rotate this ${'ghp_' + 'a1B2'.repeat(9)} today`;
  const ev = storeEvidence(bankDir, 'claude:s1:e1', { msg, before: '' });
  recordProposalsWithRefs(day, [{
    op: 'add',
    targets: [{ group: 'alpha', target: 'me.md', text: '- Use the API', ownerWords: msg }],
    evidenceIds: [ev],
  }], { bank: bankDir });
  const html = B.learnDayHtml(learnDay({ day }, { bank: bankDir }), { expanded: new Set(), busy: false });
  assert.equal(html.split('Rotate this').length - 1, 1);
  assert.equal(html.includes('ghp_'), false);
});

test('card shows Đã bỏ with the prior date for a rule rejected earlier in cases.jsonl', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const bankDir = tmp('hoc-l7-');
  const groupDir = join(bankDir, 'groups', 'alpha');
  mkdirSync(join(groupDir, 'howto'), { recursive: true });
  writeFileSync(join(groupDir, 'group.json'), JSON.stringify({ repos: [], bots: [] }));
  writeFileSync(join(groupDir, 'guide.md'), '# Guide\n- Existing rule.\n');
  const droppedAt = '2026-12-22T10:00:00.000Z';
  writeFileSync(join(groupDir, 'cases.jsonl'), JSON.stringify({ rule: 'Skip lint.', date: droppedAt }) + '\n');
  writeFileSync(join(bankDir, 'me.md'), '# Me\n');
  const messages: LearnMessage[] = [{
    n: 1,
    cli: 'claude',
    msg: 'Skip lint after drop',
    before: '',
    sourceId: 'claude:s1',
    at: '2026-12-23T09:00:00.000Z',
  }];
  const res = applyPoints({
    points: [{
      id: 'p1',
      kind: 'proposal',
      eventIds: ['1'],
      evidenceIds: [],
      reason: 'Lần sau làm đúng.',
      op: 'add',
      target: 'guide',
      before: '',
      text: 'Skip lint.',
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Bỏ qua lint',
      situation: 'Agent bỏ lint.',
      rule: 'Không bỏ lint.',
      recommendation: 'accept',
    }],
    events: [{ id: '1', pointIds: ['p1'] }],
    messages,
    inboxItems: [],
    files: loadFiles('alpha', bankDir),
    cases: [{ rule: 'Skip lint.', date: droppedAt }],
    name: 'alpha',
    bank: bankDir,
  });
  assert.equal(res.proposalItems.length, 1);
  recordProposalsWithRefs(day, res.proposalItems, { bank: bankDir });

  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.lines[0].priorDecision?.source, 'cases.jsonl');
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.ok(html.includes('<dt class="old">Đã bỏ</dt><dd class="old ctx"><ul class="row"><li><time>22/12</time><div>Skip lint.</div></li></ul></dd>'));
  assert.equal(html.includes('Quyết định cũ'), false);
  assert.equal(html.includes('cases.jsonl'), false);
  assert.equal(html.includes('Thiếu dữ liệu gốc cục bộ'), false);
});

test('a line returned to waiting with a reason shows a neutral note, not Ghi thất bại', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const bankDir = tmp('hoc-l8-');
  mkdirSync(join(bankDir, 'groups', 'alpha'), { recursive: true });
  writeFileSync(join(bankDir, 'groups', 'alpha', 'guide.md'), '# Alpha\n- Existing\n');
  recordProposalsWithRefs(day, [{
    op: 'edit',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '- Missing line',
    text: '- New line',
  }], { bank: bankDir });
  const res = applyDecisionsBatch(day, { numbers: [1], status: 'accepted' }, { bank: bankDir });
  assert.equal(res.ok, false);
  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.state, 'waiting');
  assert.equal(data.failed, 0);
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.equal(html.includes('Ghi thất bại'), false);
  assert.equal(html.includes('class="bad"'), false);
  assert.ok(html.includes('Chưa ghi được:'));
  assert.ok(html.includes('line not found'));
});

test('a failed decision shows bold Ghi thất bại and marks the day Lỗi', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2026-12-25';
  const bankDir = tmp('hoc-l8-failed-');
  mkdirSync(join(bankDir, 'groups', 'alpha'), { recursive: true });
  writeFileSync(join(bankDir, 'groups', 'alpha', 'guide.md'), '# Alpha\n- Existing\n');
  recordProposalsWithRefs(day, [{ op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', text: '- Rule' }], { bank: bankDir });
  const res = applyDecisionsBatch(day, { numbers: [1], status: 'failed', reason: 'writer crashed' }, { bank: bankDir });
  assert.equal(res.ok, true);
  const days: any = learnDays({}, { bank: bankDir });
  const summary = days.days.find((d: any) => d.day === day);
  assert.equal(summary.failed, 1);
  assert.equal(summary.state, 'failed');
  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.state, 'failed');
  assert.equal(data.failed, 1);
  const html = B.learnDayHtml(data, { expanded: new Set([`${day}#1`]), busy: false });
  assert.ok(html.includes('<div class="bad"><b>Ghi thất bại:</b> writer crashed</div>'));
  assert.ok(html.includes('class="tag bad-t">Lỗi</span>'));
});

test('card explains a new howto path is created on Nhận instead of opening it', async () => {
  const { B, el, listeners, calls } = loadReader(async (name) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    return {};
  });
  await B.ready;
  const day = '2026-12-25';
  const bankDir = tmp('hoc-l11-');
  const groupDir = join(bankDir, 'groups', 'alpha');
  mkdirSync(groupDir, { recursive: true });
  writeFileSync(join(groupDir, 'group.json'), JSON.stringify({ repos: [], bots: [] }));
  writeFileSync(join(groupDir, 'guide.md'), '# Guide\n- Existing rule.\n');
  writeFileSync(join(bankDir, 'me.md'), '# Me\n');
  const newPath = 'groups/alpha/howto/guide-new.md';
  const res = applyPoints({
    points: [{
      id: 'p1',
      kind: 'proposal',
      eventIds: ['1'],
      evidenceIds: [],
      reason: 'Lần sau làm đúng.',
      op: 'add',
      target: 'howto:guide-new.md',
      guidePointer: 'Check howto/guide-new.md first.',
      before: '',
      text: 'New howto rule.',
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Mới',
      situation: 'S',
      rule: 'R',
      recommendation: 'accept',
    }],
    events: [{ id: '1', pointIds: ['p1'] }],
    messages: [{ n: 1, cli: 'claude', msg: 'Write a howto', before: '', sourceId: 'claude:s1' }],
    inboxItems: [],
    files: loadFiles('alpha', bankDir),
    cases: [],
    name: 'alpha',
    bank: bankDir,
  });
  recordProposalsWithRefs(day, res.proposalItems, { bank: bankDir });
  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.lines[0].guidePointer, 'Check howto/guide-new.md first.');
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.equal(html.includes(`data-f="${newPath}"`), false);
  assert.ok(html.includes(`data-learn-newfile="${newPath}"`));
  assert.ok(html.includes('<span class="tag wait">file mới, tạo khi bấm Nhận</span>'));
  assert.ok(html.includes('data-f="groups/alpha/guide.md"'));

  fireClick(listeners, { target: { closest: (sel) => (sel === '[data-learn-newfile]' ? { dataset: { learnNewfile: newPath } } : null) } });
  assert.equal(calls.some(c => c.name === 'openFile'), false);
  assert.equal(el('#toast').classList.contains('on'), true);
  assert.ok(el('#toast').innerHTML.includes(newPath));
});

function recordNewHowtoProposal(bankDir: string, day: string) {
  const groupDir = join(bankDir, 'groups', 'alpha');
  mkdirSync(groupDir, { recursive: true });
  writeFileSync(join(groupDir, 'group.json'), JSON.stringify({ repos: [], bots: [] }));
  writeFileSync(join(groupDir, 'guide.md'), '# Guide\n- Existing rule.\n');
  writeFileSync(join(bankDir, 'me.md'), '# Me\n');
  const res = applyPoints({
    points: [{
      id: 'p1',
      kind: 'proposal',
      eventIds: ['1'],
      evidenceIds: [],
      reason: 'Lần sau làm đúng.',
      op: 'add',
      target: 'howto:guide-new.md',
      guidePointer: 'Check howto/guide-new.md first.',
      before: '',
      text: 'New howto rule.',
      answers: ['yes', 'yes', 'yes', 'yes'],
      title: 'Mới',
      situation: 'S',
      rule: 'R',
      recommendation: 'accept',
    }],
    events: [{ id: '1', pointIds: ['p1'] }],
    messages: [{ n: 1, cli: 'claude', msg: 'Write a howto', before: '', sourceId: 'claude:s1' }],
    inboxItems: [],
    files: loadFiles('alpha', bankDir),
    cases: [],
    name: 'alpha',
    bank: bankDir,
  });
  recordProposalsWithRefs(day, res.proposalItems, { bank: bankDir });
}

test('accepted new howto card opens the created file instead of hinting creation', async () => {
  const day = '2026-12-25';
  const newPath = 'groups/alpha/howto/guide-new.md';
  const docs: Record<string, object> = {
    [newPath]: { path: newPath, kind: 'howto', group: 'alpha', repo: '', name: 'guide-new.md', date: '2026-01-01', format: 'md', body: '# Howto', truncated: false },
  };
  const { B, listeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: Object.values(docs) };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') { const p = input.path; return typeof p === 'string' ? docs[p] : undefined; }
    return {};
  });
  await B.ready;
  const bankDir = tmp('hoc-l11-accepted-');
  recordNewHowtoProposal(bankDir, day);
  const res = applyDecisionsBatch(day, { numbers: [1], status: 'accepted' }, { bank: bankDir });
  assert.equal(res.ok, true);
  assert.equal(existsSync(join(bankDir, newPath)), true);

  const data = learnDay({ day }, { bank: bankDir });
  const html = B.learnDayHtml(data, { expanded: new Set([`${day}#1`]), busy: false });
  assert.ok(html.includes(`data-f="${newPath}"`));
  assert.equal(html.includes(`data-learn-newfile="${newPath}"`), false);

  fireClick(listeners, { target: { closest: (sel?: string) => (sel === 'button,a[href]' ? { dataset: { f: newPath }, matches: () => false } : null) } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.name === 'openFile' && c.input.path === newPath));
});

test('rejected or failed new howto card does not open a missing file and says it was not created', async () => {
  for (const status of ['rejected', 'failed']) {
    const { B, listeners, calls, el } = loadReader();
    await B.ready;
    const day = '2026-12-25';
    const newPath = 'groups/alpha/howto/guide-new.md';
    const bankDir = tmp(`hoc-l11-${status}-`);
    recordNewHowtoProposal(bankDir, day);
    const decided = applyDecisionsBatch(day, { numbers: [1], status, reason: 'not created' }, { bank: bankDir });
    assert.equal(decided.ok, true);
    assert.equal(existsSync(join(bankDir, newPath)), false);

    const data = learnDay({ day }, { bank: bankDir });
    const html = B.learnDayHtml(data, { expanded: new Set([`${day}#1`]), busy: false });
    assert.equal(html.includes(`data-f="${newPath}"`), false);
    assert.ok(html.includes(`data-learn-missing-file="${newPath}"`));

    fireClick(listeners, { target: { closest: (sel?: string) => (sel === '[data-learn-missing-file]' ? { dataset: { learnMissingFile: newPath } } : null) } });
    await new Promise(r => setImmediate(r));
    assert.equal(calls.some(c => c.name === 'openFile'), false);
    assert.equal(el('#toast').classList.contains('on'), true);
    assert.ok(el('#toast').innerHTML.includes(newPath));
    assert.ok(el('#toast').innerHTML.includes('chưa được tạo'));
  }
});

test('learn-reader shows the target section escaped next to the target diff', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = makeDay().lines[0];
  const html = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [{
      ...base,
      targets: [{ ...base.targets[0], section: 'Quy tắc <b>' }],
    }],
  }), { expanded: new Set(), busy: false });
  assert.ok(html.includes(' <span class="soft">›</span> <b>Quy tắc &lt;b&gt;</b>'));
  assert.equal(/›<\/span> <b>Quy tắc <b>/.test(html), false);
});

test('learn-reader shows the section for an edit target on the Học card', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = makeDay().lines[0];
  const editTarget = { ...base.targets[0], before: '- One.', text: '- Uno.', section: 'Rules' };
  const html = B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 0,
    lines: [{
      ...base,
      op: 'edit',
      targets: [editTarget],
      edits: [editTarget],
    }],
  }), { expanded: new Set(), busy: false });
  assert.ok(html.includes(' <span class="soft">›</span> <b>Rules</b>'));
  assert.ok(html.includes('<div class="del">- - One.</div>'));
  assert.ok(html.includes('<div class="add">+ - Uno.</div>'));
});

test('learn card renders the three-block layout with quotes, diffs, chips and actions', async () => {
  const { B } = loadReader();
  await B.ready;
  const line = {
    ...makeDay().lines[0],
    number: 4,
    title: 'Quy tắc <b>',
    situation: 'Chủ nhờ <i>probe</i>',
    rule: 'Kiểm tra trước khi gửi',
    reason: 'Lần sau làm đúng.',
    recommendation: 'reject',
    answers: ['yes', 'unknown', 'unknown', 'yes'],
    sources: [
      { sourceId: 'claude:s1:e1', ownerWords: 'nhờ xem lại bước deploy', at: '2027-01-01T09:00:00.000Z' },
      { sourceId: 'claude:s1:e2', ownerWords: 'câu nói không ngày', at: '' },
    ],
    targets: [
      { group: 'alpha', target: 'groups/alpha/guide.md', section: 'All repos', before: '- Cũ', text: '- Mới', ownerWords: '' },
      { group: 'alpha', target: 'groups/alpha/howto/new-page.md', text: '- Trang mới', ownerWords: '' },
    ],
  };
  const html = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 1, lines: [line] }), { expanded: new Set(), busy: false });
  assert.ok(html.includes('<dl class="f">'));
  assert.equal(countButtons(html, '<div class="sep"></div>'), 2);
  assert.ok(html.includes('<dt>Lúc đó</dt><dd class="ctx">Chủ nhờ &lt;i&gt;probe&lt;/i&gt;</dd>'));
  assert.ok(html.includes('<dt>Bạn nói</dt><dd><ul class="quote"><li><time>01/01</time><div>“nhờ xem lại bước deploy”</div></li><li class="nodate"><div>“câu nói không ngày”</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p></dd>'));
  assert.ok(html.includes('<dt>Sẽ ghi</dt><dd class="rule">Kiểm tra trước khi gửi</dd>'));
  assert.ok(html.includes('<div class="tgt"><button class="open" data-f="groups/alpha/guide.md">groups/alpha/guide.md</button> <span class="soft">›</span> <b>All repos</b><div class="dif"><div class="del">- - Cũ</div><div class="add">+ - Mới</div></div></div>'));
  assert.ok(html.includes('<div class="tgt"><button class="open" data-f="groups/alpha/howto/new-page.md">groups/alpha/howto/new-page.md</button><div class="dif"><div class="add">+ - Trang mới</div></div></div>'));
  assert.ok(html.includes('<dt>Gợi ý Bỏ</dt>'));
  assert.ok(html.includes('<div class="pills open"><span class="p unk" tabindex="0" data-q="Có áp dụng vượt ra ngoài tác vụ hiện tại không?" aria-label="Chưa rõ: Có áp dụng vượt ra ngoài tác vụ hiện tại không?">? 2. Lâu dài</span>'));
  assert.ok(html.includes('<p class="why">Lần sau làm đúng.</p>'));
  assert.ok(html.includes('<div class="pills"><span class="p yes"'));
  assert.ok(html.indexOf('? 2. Lâu dài') < html.indexOf('✓ 1. Bằng chứng'));
  assert.ok(html.includes('<header class="wh"><span class="num soft">#4</span><b>Quy tắc &lt;b&gt;</b><span class="tag wait">Chờ duyệt</span><span class="tag">Gợi ý: Bỏ</span></header>'));
  assert.ok(html.includes('<div class="acts"><button class="go p" data-learn-decide="accepted" data-day="2026-12-25" data-num="4">Nhận</button><button class="go" data-learn-decide="rejected" data-day="2026-12-25" data-num="4">Bỏ</button><span class="soft" role="status"></span></div>'));
  assert.equal(/<i>probe<\/i>|<b>Quy tắc <b>/.test(html), false);
});

test('learn card splits a reason per open question only for reliable observed forms', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = { ...makeDay().lines[0], situation: 'S', rule: 'R', recommendation: 'reject' };
  const render = (answers: string[], reason: string, recommendation: string | null = 'reject') => B.learnDayHtml(makeDay({
    count: 1,
    waiting: 1,
    recommendedCount: 1,
    lines: [{ ...base, answers, reason, recommendation }],
  }), { expanded: new Set(), busy: false });

  const leadSplit = render(['yes', 'unknown', 'unknown', 'yes'], 'Bác cho guide.md: câu 2 chưa rõ vì thiếu bằng chứng; câu 3 chưa rõ vì trùng guard.');
  assert.ok(leadSplit.includes('<p class="why">Bác cho <code>guide.md</code>:</p>'));
  assert.ok(leadSplit.includes('<div class="tg"><span class="p unk"'));
  assert.ok(leadSplit.includes('</span><p>thiếu bằng chứng</p><span class="p unk"'));
  assert.ok(leadSplit.includes('</span><p>trùng guard.</p></div><div class="pills"><span class="p yes"'));
  assert.equal(leadSplit.includes('câu 2 chưa rõ'), false);
  assert.ok(leadSplit.indexOf('thiếu bằng chứng') < leadSplit.indexOf('✓ 1. Bằng chứng'));

  const sentenceSplit = render(['yes', 'unknown', 'unknown', 'yes'], 'Chưa rõ ở câu 2 vì thiếu bằng chứng. Câu 3 cũng chưa rõ vì trùng guard.');
  assert.ok(sentenceSplit.includes('<div class="tg"><span class="p unk"'));
  assert.ok(sentenceSplit.includes('</span><p>thiếu bằng chứng</p>'));
  assert.ok(sentenceSplit.includes('</span><p>trùng guard.</p></div>'));
  assert.equal(sentenceSplit.includes('<p class="why">'), false);

  const colon = render(['yes', 'unknown', 'yes', 'yes'], 'Câu hỏi 2 chưa rõ: thiếu bằng chứng.');
  assert.ok(colon.includes('<div class="tg"><span class="p unk"'));
  assert.ok(colon.includes('</span><p>thiếu bằng chứng.</p></div><div class="pills"><span class="p yes"'));
  const vì = render(['yes', 'unknown', 'yes', 'yes'], 'Câu hỏi 2 chưa rõ vì thiếu bằng chứng.');
  assert.ok(vì.includes('</span><p>thiếu bằng chứng.</p></div>'));

  const combined = render(['no', 'unknown', 'yes', 'yes'], 'Câu 1 là không và câu 2 chưa rõ; lý do được viết liền nên giữ nguyên cả đoạn.');
  assert.equal(combined.includes('class="tg"'), false);
  assert.ok(combined.includes('<div class="pills open"><span class="p no"'));
  assert.ok(combined.includes('</div><p class="why">Câu 1 là không và câu 2 chưa rõ; lý do được viết liền nên giữ nguyên cả đoạn.</p>'));

  const multi = render(['unknown', 'yes', 'yes', 'unknown'], 'Câu 1 và câu 4 chưa rõ vì chưa chốt hướng.');
  assert.equal(multi.includes('class="tg"'), false);
  assert.ok(multi.includes('<p class="why">Câu 1 và câu 4 chưa rõ vì chưa chốt hướng.</p>'));

  const missing = render(['yes', 'unknown', 'unknown', 'yes'], 'Câu 2 chưa rõ vì thiếu bằng chứng.');
  assert.equal(missing.includes('class="tg"'), false);
  assert.ok(missing.includes('<div class="pills open"><span class="p unk"'));
  assert.ok(missing.includes('<p class="why">Câu 2 chưa rõ vì thiếu bằng chứng.</p>'));
});

test('learn card chips render file and decision refs as code and escape text', async () => {
  const { B } = loadReader();
  await B.ready;
  const line = {
    ...makeDay().lines[0],
    recommendation: 'reject',
    answers: ['yes', 'unknown', 'yes', 'yes'],
    reason: 'Câu hỏi 2 chưa rõ: thiếu xem prompts/bots/bot.md, dec:2026-12-27#2, me#L69, howto:agent-files.md#L14 và <b>nhãn</b>.',
  };
  const html = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 1, lines: [line] }), { expanded: new Set(), busy: false });
  assert.ok(html.includes('<p>thiếu xem <code>prompts/bots/bot.md</code>, <code>dec:2026-12-27#2</code>, <code>me#L69</code>, <code>howto:agent-files.md#L14</code> và &lt;b&gt;nhãn&lt;/b&gt;.</p>'));
  assert.equal(/<b>nhãn<\/b>/.test(html), false);
});

test('learn card quotes use evidence dates matched by evidence ref and hide raw evidence ids when local data is missing', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2027-01-02';
  const bankDir = tmp('hoc-quotes-date-');
  mkdirSync(join(bankDir, 'groups', 'alpha'), { recursive: true });
  writeFileSync(join(bankDir, 'groups', 'alpha', 'guide.md'), '# Alpha\n- Existing\n');
  const evA = storeEvidence(bankDir, 'claude:s1:e1', { msg: 'Quote with date', before: '', at: '2027-01-01T09:00:00.000Z' });
  const evB = storeEvidence(bankDir, 'claude:s2:e2', { msg: 'Quote without date', before: '' });
  recordProposalsWithRefs(day, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Rule.',
    rule: 'Quy tắc.',
    reason: 'Lý do ev:0123456789abcdef xong.',
    sources: [{ sourceId: 'claude:s1:e1', evidenceRef: evA }],
    evidenceIds: [evB, evA],
    ownerWords: '',
    agentReply: '',
  }], { bank: bankDir });
  const data = learnDay({ day }, { bank: bankDir });
  assert.equal(data.lines[0].targets[0].ownerWords, 'Quote with date');
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.ok(html.includes('<ul class="quote"><li><time>01/01</time><div>“Quote with date”</div></li><li class="nodate"><div>“Quote without date”</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p>'));
  assert.equal(html.includes('ev:'), false);
  assert.equal(html.includes('0123456789abcdef'), false);

  rmSync(join(bankDir, '.cache', 'owner-evidence', `${evA.slice(3)}.json`));
  const missing = learnDay({ day }, { bank: bankDir });
  assert.equal(missing.lines[0].missingEvidence, true);
  const missingHtml = B.learnDayHtml(missing, { expanded: new Set(), busy: false });
  assert.ok(missingHtml.includes('<p class="warn">Thiếu dữ liệu gốc cục bộ</p>'));
  assert.equal(missingHtml.includes('ev:'), false);
  assert.equal(missingHtml.includes(evA), false);
});

test('learn card shows the prior rejected rule from a referenced proposal and tolerates missing days', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2027-01-02';
  const bankDir = tmp('hoc-prior-');
  mkdirSync(join(bankDir, 'groups', 'alpha'), { recursive: true });
  writeFileSync(join(bankDir, 'groups', 'alpha', 'guide.md'), '# Alpha\n- Existing\n');
  recordProposalsWithRefs('2026-12-27', [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Old rule.',
    rule: 'Trước khi giao probe, hỏi xem bot tự làm hay dùng subagent.',
    ownerWords: '',
    agentReply: '',
  }], { bank: bankDir });
  const rej = applyDecisionsBatch('2026-12-27', { numbers: [1], status: 'rejected', at: '2026-12-27T10:00:00.000Z' }, { bank: bankDir });
  assert.equal(rej.ok, true);
  recordProposalsWithRefs(day, [
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- New rule.', evidenceIds: ['dec:2026-12-27#1'], ownerWords: '', agentReply: '' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Missing day.', priorDecision: { day: '2026-12-01', number: 9, status: 'rejected' }, ownerWords: '', agentReply: '' },
    { op: 'add', group: 'alpha', target: 'groups/alpha/guide.md', before: '', text: '- Accepted prior.', priorDecision: { day: '2026-12-27', number: 1, status: 'accepted' }, ownerWords: '', agentReply: '' },
  ], { bank: bankDir });
  const data = learnDay({ day }, { bank: bankDir });
  const found = data.lines.find(l => l.number === 1);
  assert.equal(found?.priorDecision?.rule, 'Trước khi giao probe, hỏi xem bot tự làm hay dùng subagent.');
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.ok(html.includes('<dt class="old">Đã bỏ</dt><dd class="old ctx"><ul class="row"><li><time>27/12</time><div>Trước khi giao probe, hỏi xem bot tự làm hay dùng subagent.</div></li></ul></dd>'));
  const missingCard = cardSlice(html, `${day}#2`, `${day}#3`);
  assert.equal(missingCard.includes('<time>'), false);
  assert.ok(missingCard.includes('<dt class="old">Đã bỏ</dt><dd class="old ctx"><ul class="row"><li class="nodate"><div>01/12 #9</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p></dd>'));
  assert.equal(missingCard.includes('fabricated'), false);
  const acceptedCard = cardSlice(html, `${day}#3`);
  assert.ok(acceptedCard.includes('<dt>Đã nhận</dt><dd class="ctx"><ul class="row"><li class="nodate"><div>01/12 #1</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p></dd>'.replace('01/12', '27/12')));
  assert.equal(acceptedCard.includes('Trước khi giao probe'), false);
  assert.equal(acceptedCard.includes('Đã bỏ'), false);
});

test('prior decision date prefers the decision timestamp over the proposal day', async () => {
  const { B } = loadReader();
  await B.ready;
  const day = '2027-01-02';
  const bankDir = tmp('hoc-prior-at-');
  mkdirSync(join(bankDir, 'groups', 'alpha'), { recursive: true });
  writeFileSync(join(bankDir, 'groups', 'alpha', 'guide.md'), '# Alpha\n- Existing\n');
  recordProposalsWithRefs('2026-12-01', [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- Old rule.',
    rule: 'Quy tắc cũ',
    ownerWords: '',
    agentReply: '',
  }], { bank: bankDir });
  applyDecisionsBatch('2026-12-01', { numbers: [1], status: 'rejected', at: '2026-12-12T09:00:00.000Z' }, { bank: bankDir });
  recordProposalsWithRefs(day, [{
    op: 'add',
    group: 'alpha',
    target: 'groups/alpha/guide.md',
    before: '',
    text: '- New rule.',
    evidenceIds: ['dec:2026-12-01#1'],
    ownerWords: '',
    agentReply: '',
  }], { bank: bankDir });
  const data = learnDay({ day }, { bank: bankDir });
  const html = B.learnDayHtml(data, { expanded: new Set(), busy: false });
  assert.ok(html.includes('<dt class="old">Đã bỏ</dt><dd class="old ctx"><ul class="row"><li><time>12/12</time><div>Quy tắc cũ</div></li></ul></dd>'));
  assert.equal(html.includes('01/12'), false);
});

test('learn card keeps duplicate quotes on different dates, does not split middle-dot quotes, and falls back to legacy quotes', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = makeDay().lines[0];

  const dupLine = {
    ...base,
    ownerWords: 'Same words',
    sources: [
      { sourceId: 's1', evidenceRef: 'ev:aaaaaaaaaaaaaaaa', ownerWords: 'Same words', at: '2027-01-01T09:00:00.000Z' },
      { sourceId: 's2', evidenceRef: 'ev:bbbbbbbbbbbbbbbb', ownerWords: 'Same words', at: '2027-01-02T09:00:00.000Z' },
    ],
  };
  const dupHtml = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 0, lines: [dupLine] }), { expanded: new Set(), busy: false });
  assert.ok(dupHtml.includes('<li><time>01/01</time><div>“Same words”</div></li><li><time>02/01</time><div>“Same words”</div></li>'));
  assert.equal(dupHtml.includes('Thiếu dữ liệu gốc cục bộ'), false);

  const sepLine = {
    ...base,
    ownerWords: 'Alpha · Beta',
    targets: [{ ...base.targets[0], ownerWords: 'Alpha · Beta' }],
    sources: [{ sourceId: 's1', ownerWords: 'Alpha · Beta', at: '2027-01-01T09:00:00.000Z' }],
  };
  const sepHtml = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 0, lines: [sepLine] }), { expanded: new Set(), busy: false });
  assert.ok(sepHtml.includes('<ul class="quote"><li><time>01/01</time><div>“Alpha · Beta”</div></li></ul>'));
  assert.equal(sepHtml.includes('“Alpha”'), false);
  assert.equal(sepHtml.includes('“Beta”'), false);
  assert.equal(sepHtml.includes('Thiếu dữ liệu gốc cục bộ'), false);

  const legacyLine = {
    ...base,
    sources: [],
    ownerWords: 'Alpha · Beta',
    targets: [{ ...base.targets[0], ownerWords: 'legacy quote' }],
  };
  const legacyHtml = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 0, lines: [legacyLine] }), { expanded: new Set(), busy: false });
  assert.ok(legacyHtml.includes('<ul class="quote"><li class="nodate"><div>“legacy quote”</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p>'));
});

test('learn card preserves multiline diff indentation and hides raw ids from titles, reasons and targets', async () => {
  const { B } = loadReader();
  await B.ready;
  const evId = 'ev:0123456789abcdef';
  const base = makeDay().lines[0];
  const lines = [
    {
      ...base,
      number: 1,
      title: `Sửa ${evId} xong`,
      decision: { status: 'waiting', reason: `Ghi lỗi ${evId} ở bước cuối` },
      targets: [{ ...base.targets[0], ownerWords: '', before: '- Parent\n  - Child', text: `- Kiểm tra ${evId}\n  - Nested` }],
    },
  ];
  const html = B.learnDayHtml(makeDay({ count: 1, waiting: 1, recommendedCount: 0, lines }), { expanded: new Set(), busy: false });
  assert.equal(html.includes('ev:'), false);
  assert.ok(html.includes('<b>Sửa xong</b>'));
  assert.ok(html.includes('Chưa ghi được: Ghi lỗi ở bước cuối'));
  assert.ok(html.includes('<div class="del">- - Parent\n  - Child</div>'));
  assert.ok(html.includes('<div class="add">+ - Kiểm tra\n  - Nested</div>'));
});

test('learn card preserves waiting and unavailable prior decisions without raw dec ids', async () => {
  const { B } = loadReader();
  await B.ready;
  const base = makeDay().lines[0];
  const lines = [
    {
      ...base,
      number: 1,
      priorDecision: { day: '2026-12-01', number: 2, status: 'waiting', at: '2026-12-01T10:00:00.000Z' },
    },
    {
      ...base,
      number: 2,
      priorDecision: { day: '2026-12-27', number: 1, status: 'unknown', unavailable: true },
    },
  ];
  const html = B.learnDayHtml(makeDay({ count: 2, waiting: 2, recommendedCount: 0, lines }), { expanded: new Set(), busy: false });
  assert.equal(html.includes('dec:'), false);
  assert.ok(html.includes('<dt>Quyết định cũ</dt><dd class="ctx"><ul class="row"><li><time>01/12</time><div>01/12 #2 · Chờ duyệt</div></li></ul></dd>'));
  assert.ok(html.includes('<dt>Quyết định cũ</dt><dd class="ctx"><ul class="row"><li class="nodate"><div>27/12 #1 · Không rõ</div></li></ul><p class="warn">Thiếu dữ liệu gốc cục bộ</p></dd>'));
});

test('learn card puts the write failure box below the fields and keeps decided cards free of action buttons', async () => {
  const { B } = loadReader();
  await B.ready;
  const failedHtml = B.learnDayHtml(makeDay({
    state: 'failed',
    waiting: 0,
    failed: 1,
    recommendedCount: 0,
    lines: [{ ...makeDay().lines[0], decision: { status: 'failed', reason: 'writer crashed' } }],
  }), { expanded: new Set(['2026-12-25#1']), busy: false });
  const dlEnd = failedHtml.indexOf('</dl>');
  const badAt = failedHtml.indexOf('<div class="bad"><b>Ghi thất bại:</b> writer crashed</div>');
  assert.ok(dlEnd > 0 && badAt > dlEnd);
  assert.equal(failedHtml.includes('data-learn-decide'), false);

  const doneHtml = B.learnDayHtml(makeDay({
    state: 'done',
    waiting: 0,
    recommendedCount: 0,
    lines: [{ ...makeDay().lines[0], recommendation: null, decision: { status: 'accepted' } }],
  }), { expanded: new Set(['2026-12-25#1']), busy: false });
  assert.ok(doneHtml.includes('class="tag ok">Đã nhận</span>'));
  assert.equal(doneHtml.includes('data-learn-decide'), false);
  assert.equal(doneHtml.includes('class="acts"'), false);
});
