import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
type RequestImpl = (name: string, input: JsonObject) => unknown;
type PluginListener = (payload: JsonObject) => void;

interface FakeEvent {
  target: {
    id?: string;
    value?: string;
    closest?: (selector?: string) => { dataset?: Record<string, string>; matches?: () => boolean } | null;
  };
}
type FakeListener = (event: FakeEvent) => void;

interface UiEl {
  id?: string;
  innerHTML: string;
  value: string;
  textContent: string;
  hidden: boolean;
  scrollTop: number;
  scrollLeft: number;
  dataset: Record<string, string>;
  classList: { add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector: (s: string) => unknown;
  [key: string]: unknown;
}

function makeDom() {
  const els = new Map<string, UiEl>();
  const active: { current: any } = { current: null };
  const body = { id: 'body', dataset: {}, innerHTML: '', focus() { active.current = body; } };
  const el = (id: string): UiEl => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, scrollTop: 0, scrollLeft: 0, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() { active.current = this; }, querySelector: () => null });
    return els.get(id)!;
  };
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
    querySelector: (s: string) => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: FakeListener) => { listeners.add(type, fn); },
  };
  return { document, el, listeners };
}

interface ListChild {
  tag: string;
  id: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  focus(): void;
  closest(selector: string): ListChild | null;
  matches(selector?: string): boolean;
}

function childMatches(sel: string, child: ListChild): boolean {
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

function listChildren(html: string, setActive: (child: ListChild) => void): ListChild[] {
  const out: ListChild[] = [];
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    if (!Object.keys(attrs).length) continue;
    const dataset: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = v;
    }
    const child: ListChild = {
      tag: m[1].toLowerCase(),
      id: attrs.id || '',
      dataset,
      attrs,
      focus() { setActive(child); },
      closest(sel: string) { return childMatches(sel, child) ? child : null; },
      matches(sel?: string) { return childMatches(sel ?? '', child); },
    };
    out.push(child);
  }
  return out;
}

function focusableList(el: (id: string) => UiEl, document: any) {
  let html = '';
  let cache: ListChild[] = [];
  const list = el('#slist') as any;
  let value = list.innerHTML;
  Object.defineProperty(list, 'innerHTML', {
    get() { return value; },
    set(v: string) {
      value = String(v);
      if (document.activeElement !== list) document.activeElement = document.body;
    },
    configurable: true,
  });
  const parse = (): ListChild[] => {
    if (list.innerHTML !== html) {
      html = list.innerHTML;
      cache = listChildren(html, child => { document.activeElement = child; });
    }
    return cache;
  };
  list.querySelector = (sel: string) => parse().find(c => childMatches(sel, c)) ?? null;
  list.querySelectorAll = (sel: string) => parse().filter(c => childMatches(sel, c));
  document.querySelectorAll = (sel: string) => (sel.includes('#slist') ? list.querySelectorAll(sel) : []);
  return {
    find: (sel: string): ListChild | null => parse().find(c => childMatches(sel, c)) ?? null,
    all: (): ListChild[] => parse(),
  };
}

function loadSidebar(files: Array<Record<string, unknown>> = [], requestImpl?: RequestImpl, storage: Record<string, unknown> = {}) {
  const { document, el, listeners } = makeDom();
  const pluginListeners = new Map<string, PluginListener>();
  const storageData = new Map<string, unknown>(Object.entries(storage).map(([k, v]): [string, unknown] => [k, structuredClone(v)]));
  let storageListener: ((e: { key: string }) => void) | null = null;
  const orca = {
    plugin: {
      request: requestImpl || (async (name: string) => (name === 'files' ? { rev: '1', pollMs: 60000, files } : { results: [], total: 0 })),
      on: (ev: string, fn: PluginListener) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => (storageData.has(k) ? structuredClone(storageData.get(k)) : null),
      set: async (k: string, v: unknown) => {
        storageData.set(k, structuredClone(v));
        if (storageListener) storageListener({ key: k });
      },
      onDidChange: (fn: (e: { key: string }) => void) => { storageListener = fn; },
    },
  };
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, document, el, listeners, pluginListeners, storageData, triggerStorage: (key: string) => storageListener?.({ key }) };
}

const rowOf = (html: string, path: string) => {
  const at = html.indexOf(`data-f="${path}"`);
  assert.notEqual(at, -1, `row ${path}`);
  const start = html.lastIndexOf('<button', at);
  const close = html.indexOf('</button>', at);
  return html.slice(start, close);
};

const SAMPLE_FILES = [
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/howto/deploy.md', kind: 'howto', group: 'alpha', repo: '', name: 'deploy', date: '2026-01-02', summary: 'How to deploy', dead: false },
  { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-03', summary: '', dead: false },
  { path: 'knowledge/api/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-04', summary: 'API overview', dead: false },
  { path: 'knowledge/global/conventions.md', kind: 'knowledge', group: '', repo: 'global', name: 'conventions', date: '2026-01-05', summary: 'Shared rules', dead: false },
];

test('sidebar groups files by group with guide, howto, gfile, knowledge by repo and global last', async () => {
  const { B, el, listeners } = loadSidebar(SAMPLE_FILES);
  await B.ready;
  const closedHtml = B.sidebarHtml();
  assert.ok(closedHtml.indexOf('alpha') < closedHtml.indexOf('Dùng chung'));
  assert.equal(closedHtml.includes('groups/alpha/guide.md'), false);

  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 's:alpha:guide' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 's:alpha:howto' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 's:alpha:gfile' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'g:global' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:global:global' } }) } });

  const html = B.sidebarHtml();
  assert.ok(html.includes('data-f="groups/alpha/guide.md"'));
  assert.ok(html.includes('data-f="groups/alpha/howto/deploy.md"'));
  assert.ok(html.includes('data-f="groups/alpha/group.json"'));
  assert.ok(html.includes('data-f="knowledge/api/overview.md"'));
  assert.ok(html.includes('data-f="knowledge/global/conventions.md"'));
  assert.ok(el('#sg').innerHTML.includes('<option value="alpha"'));
  assert.ok(el('#sg').innerHTML.includes('<option value="global"'));
});

test('sidebar escapes hostile file names and summaries and highlights search results', async () => {
  const hostile = [
    { path: 'knowledge/global/x.md', kind: 'knowledge', group: '', repo: 'global', name: '<img src=x onerror=alert(1)>', date: '2026-01-01', summary: '<script>alert(2)</script>', dead: false },
  ];
  const { B, listeners } = loadSidebar(hostile);
  await B.ready;
  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { tw: 'g:global' } }) } });
  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { tw: 'k:global:global' } }) } });
  const html = B.sidebarHtml();
  assert.equal(/<img|<script/i.test(html), false);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  B.setResults({
    total: 1,
    results: [{ path: 'knowledge/global/x.md', kind: 'knowledge', group: '', repo: 'global', name: 'x', before: '<b>', hit: 'match', after: '</b>' }],
  });
  listeners.get('input')[0]({ target: { id: 'sq', value: 'match' } });
  const sHtml = B.sidebarHtml();
  assert.equal(/<b>match<\/b>/.test(sHtml), false);
  assert.ok(sHtml.includes('&lt;b&gt;<mark>match</mark>&lt;/b&gt;'));
});

const SYSTEM_FILES = [
  { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-06', summary: '', dead: false },
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/cases.jsonl', kind: 'gfile', group: 'alpha', repo: '', name: 'cases', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/inbox.jsonl', kind: 'gfile', group: 'alpha', repo: '', name: 'inbox', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/howto/deploy.md', kind: 'howto', group: 'alpha', repo: '', name: 'deploy', date: '2026-01-02', summary: 'How', dead: false },
  { path: 'groups/alpha/notes.md', kind: 'gfile', group: 'alpha', repo: '', name: 'notes', date: '2026-01-02', summary: '', dead: false },
  { path: 'knowledge/api/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-04', summary: 'API', dead: false },
  { path: 'knowledge/api/zeta.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'zeta', date: '2026-01-05', summary: 'Z', dead: false },
];

test('sidebar pins me.md at the top with the system label, outside groups and under a group filter', async () => {
  const { B, listeners } = loadSidebar(SYSTEM_FILES);
  await B.ready;
  let html = B.sidebarHtml();
  assert.ok(html.includes('class="nv fr sys k-me" data-f="me.md"'));
  assert.ok(html.includes('<span class="el">me.md</span><span class="tag">Hồ sơ</span>'));
  assert.ok(html.indexOf('data-f="me.md"') < html.indexOf('data-tw="g:alpha"'));
  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  html = B.sidebarHtml();
  assert.ok(html.indexOf('data-f="me.md"') < html.indexOf('data-f="groups/alpha/guide.md"'));

  listeners.get('change')[0]({ target: { id: 'sg', value: 'alpha' } });
  const filtered = B.sidebarHtml();
  assert.ok(filtered.includes('data-f="me.md"'));
  assert.ok(filtered.includes('data-f="groups/alpha/guide.md"'));
  assert.equal(filtered.includes('data-tw="g:alpha"'), false);

  const missing = loadSidebar(SAMPLE_FILES);
  await missing.B.ready;
  assert.equal(missing.B.sidebarHtml().includes('data-f="me.md"'), false);
});

test('sidebar renders system files with exact filenames, labels, highlight class and fixed order', async () => {
  const { B, listeners } = loadSidebar(SYSTEM_FILES);
  await B.ready;
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  const html = B.sidebarHtml();
  const pairs = [['guide.md', 'Hướng dẫn', 'k-guide'], ['group.json', 'Cấu hình', 'k-config'], ['cases.jsonl', 'Bài học', 'k-cases'], ['inbox.jsonl', 'Inbox', 'k-inbox']];
  for (const [name, label, cls] of pairs) {
    assert.ok(html.includes(`class="nv fr sys ${cls}" data-f="groups/alpha/${name}"`), name);
    assert.ok(html.includes(`<span class="el">${name}</span><span class="tag">${label}</span>`), name);
  }
  assert.ok(html.includes('class="nv fr sys k-overview" data-f="knowledge/api/overview.md"'));
  assert.ok(html.includes('<span class="el">overview.md</span><span class="tag">Tổng quan</span>'));
  assert.ok(html.includes('class="nv fr" data-f="groups/alpha/notes.md"'));
  assert.ok(html.includes('<span class="el">notes</span><span class="num">'));
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('data-f="groups/alpha/guide.md"') < at('data-f="groups/alpha/group.json"'));
  assert.ok(at('data-f="groups/alpha/group.json"') < at('data-f="groups/alpha/cases.jsonl"'));
  assert.ok(at('data-f="groups/alpha/cases.jsonl"') < at('data-f="groups/alpha/inbox.jsonl"'));
  assert.ok(at('data-f="groups/alpha/inbox.jsonl"') < at('>Howto<'));
  assert.ok(at('>Howto<') < at('>Knowledge<'));
  assert.ok(at('>Knowledge<') < at('data-f="groups/alpha/notes.md"'));
  assert.ok(at('>Knowledge<') < at('data-f="knowledge/api/overview.md"'));
  assert.ok(at('data-f="knowledge/api/overview.md"') < at('data-f="knowledge/api/zeta.md"'));
});

test('Dùng chung groups shared knowledge by global repo then ungrouped repos and filter selects it', async () => {
  const shared = [
    { path: 'knowledge/global/b.md', kind: 'knowledge', group: '', repo: 'global', name: 'b', date: '2026-01-01', summary: '', dead: false },
    { path: 'knowledge/global/a.md', kind: 'knowledge', group: '', repo: 'global', name: 'a', date: '2026-01-01', summary: '', dead: false },
    { path: 'knowledge/zebra/z.md', kind: 'knowledge', group: '', repo: 'zebra', name: 'z', date: '2026-01-01', summary: '', dead: false },
    { path: 'knowledge/apple/x.md', kind: 'knowledge', group: '', repo: 'apple', name: 'x', date: '2026-01-01', summary: '', dead: false },
  ];
  const { B, el, listeners } = loadSidebar(shared);
  await B.ready;
  const click = listeners.get('click')[0];
  let html = B.sidebarHtml();
  assert.ok(html.includes('class="tg1" data-tw="g:global"'));
  assert.ok(html.includes('<span class="el">Dùng chung</span><span class="num">4</span>'));
  assert.equal(html.includes('data-tw="k:global:global"'), false);

  click({ target: { closest: () => ({ dataset: { tw: 'g:global' } }) } });
  html = B.sidebarHtml();
  assert.ok(html.includes('class="tg2 rp1" data-tw="k:global:global" aria-expanded="false"'));
  assert.ok(html.includes('class="tg2 rp1" data-tw="k:global:apple" aria-expanded="false"'));
  assert.ok(html.includes('class="tg2 rp1" data-tw="k:global:zebra" aria-expanded="false"'));
  assert.ok(html.indexOf('data-tw="k:global:global"') < html.indexOf('data-tw="k:global:apple"'));
  assert.ok(html.indexOf('data-tw="k:global:apple"') < html.indexOf('data-tw="k:global:zebra"'));
  assert.equal(html.includes('data-f="knowledge/global/a.md"'), false);
  assert.equal(html.includes('data-f="knowledge/apple/x.md"'), false);

  click({ target: { closest: () => ({ dataset: { tw: 'k:global:global' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:global:zebra' } }) } });
  html = B.sidebarHtml();
  assert.ok(html.includes('data-f="knowledge/global/a.md"'));
  assert.ok(html.includes('data-f="knowledge/global/b.md"'));
  assert.ok(html.includes('data-f="knowledge/zebra/z.md"'));
  assert.equal(html.includes('data-f="knowledge/apple/x.md"'), false);

  assert.ok(el('#sg').innerHTML.includes('<option value="global"'));
  listeners.get('change')[0]({ target: { id: 'sg', value: 'global' } });
  const filtered = B.sidebarHtml();
  assert.equal(filtered.includes('data-tw="g:global"'), false);
  assert.ok(filtered.includes('data-tw="k:global:apple"'));
  assert.ok(filtered.includes('data-tw="k:global:global"'));
  assert.ok(filtered.includes('data-f="knowledge/global/a.md"'));
});

const DEAD_FILES = [
  { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-06', summary: '', dead: false },
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'knowledge/api/live.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'live', date: '2026-01-02', summary: '', dead: false },
  { path: 'knowledge/api/old.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'old', date: '2026-01-02', summary: '', dead: true },
  { path: 'knowledge/beta/gone.md', kind: 'knowledge', group: 'beta', repo: 'beta', name: 'gone', date: '2026-01-02', summary: '', dead: true },
  { path: 'knowledge/global/shared.md', kind: 'knowledge', group: '', repo: 'global', name: 'shared', date: '2026-01-02', summary: '', dead: false },
  { path: 'knowledge/global/old-shared.md', kind: 'knowledge', group: '', repo: 'global', name: 'old-shared', date: '2026-01-02', summary: '', dead: true },
];

test('sidebar hides dead notes by default, shows visible counts and a scoped toggle, then reveals them with .old', async () => {
  const { B, el, listeners, storageData } = loadSidebar(DEAD_FILES);
  await B.ready;
  let html = B.sidebarHtml();
  assert.equal(html.includes('data-f="knowledge/api/old.md"'), false);
  assert.equal(html.includes('data-f="knowledge/beta/gone.md"'), false);
  assert.equal(html.includes('data-f="knowledge/global/old-shared.md"'), false);
  assert.equal(el('#sg').innerHTML.includes('<option value="beta"'), false);
  assert.ok(el('#sg').innerHTML.includes('<option value="alpha"'));
  assert.ok(html.includes('data-dead-toggle="1"'));
  assert.ok(html.includes('aria-pressed="false"'));
  assert.ok(html.includes('Hiện note đã bỏ (3)'));

  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'g:global' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:global:global' } }) } });
  html = B.sidebarHtml();
  assert.ok(html.includes('<span class="el">Alpha</span><span class="num">2</span>'));
  assert.ok(html.includes('<span class="el">Dùng chung</span><span class="num">1</span>'));
  assert.equal(html.includes('data-tw="g:beta"'), false);
  assert.equal(html.includes('data-f="knowledge/api/old.md"'), false);

  click({ target: { closest: () => ({ dataset: { deadToggle: '1' } }) } });
  html = B.sidebarHtml();
  assert.equal(B.getState().showDead, true);
  const savedState = storageData.get('state:sidebar');
  assert.equal(isRecord(savedState) ? savedState.showDead : undefined, true);
  assert.ok(html.includes('aria-pressed="true"'));
  assert.ok(html.includes('Ẩn note đã bỏ (3)'));
  assert.ok(html.includes('data-f="knowledge/api/old.md"'));
  assert.ok(html.includes('data-f="knowledge/global/old-shared.md"'));
  assert.ok(html.includes('data-tw="g:beta"'));
  assert.match(html, /<span class="el old">Old<\/span>/);
  assert.ok(html.includes('data-f="knowledge/api/live.md"'));
  assert.ok(html.includes('<span class="el">Alpha</span><span class="num">3</span>'));
  assert.ok(html.includes('<span class="el">Dùng chung</span><span class="num">2</span>'));

  listeners.get('change')[0]({ target: { id: 'sg', value: 'alpha' } });
  assert.ok(B.sidebarHtml().includes('Ẩn note đã bỏ (1)'));
  listeners.get('change')[0]({ target: { id: 'sg', value: 'global' } });
  assert.ok(B.sidebarHtml().includes('Ẩn note đã bỏ (1)'));
  listeners.get('change')[0]({ target: { id: 'sg', value: '' } });
  assert.ok(B.sidebarHtml().includes('Ẩn note đã bỏ (3)'));

  B.setResults({ total: 1, results: [{ path: 'knowledge/api/old.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'old', before: '', hit: 'old', after: '' }] });
  listeners.get('input')[0]({ target: { id: 'sq', value: 'old' } });
  html = B.sidebarHtml();
  assert.equal(html.includes('data-dead-toggle'), false);
  assert.ok(html.includes('data-f="knowledge/api/old.md"'));
});

test('sidebar hides a dead me.md until dead notes are shown, then keeps it pinned with .old', async () => {
  const files = [{ path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-06', summary: '', dead: true }];
  const { B, listeners } = loadSidebar(files);
  await B.ready;
  assert.equal(B.sidebarHtml().includes('data-f="me.md"'), false);
  assert.ok(B.sidebarHtml().includes('Hiện note đã bỏ (1)'));
  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { deadToggle: '1' } }) } });
  const html = B.sidebarHtml();
  assert.ok(html.includes('class="nv fr sys k-me" data-f="me.md"'));
  assert.ok(html.includes('<span class="el old">me.md</span>'));
});

const ICON_FILES = [
  { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-06', summary: '', dead: false },
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/cases.jsonl', kind: 'gfile', group: 'alpha', repo: '', name: 'cases', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/inbox.jsonl', kind: 'gfile', group: 'alpha', repo: '', name: 'inbox', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/notes.md', kind: 'gfile', group: 'alpha', repo: '', name: 'notes', date: '2026-01-02', summary: '', dead: false },
  { path: 'knowledge/api/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-04', summary: '', dead: false },
  { path: 'knowledge/api/decisions.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'decisions', date: '2026-01-04', summary: '', dead: false },
  { path: 'knowledge/api/zeta.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'zeta', date: '2026-01-05', summary: '', dead: false },
];

test('sidebar draws one aria-hidden kind icon before the name on each default row and none on ordinary notes', async () => {
  const { B, listeners } = loadSidebar(ICON_FILES);
  await B.ready;
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  const html = B.sidebarHtml();
  const defaults = [
    'me.md',
    'groups/alpha/guide.md',
    'groups/alpha/group.json',
    'groups/alpha/cases.jsonl',
    'groups/alpha/inbox.jsonl',
    'knowledge/api/overview.md',
    'knowledge/api/decisions.md',
  ];
  const icons = new Set();
  for (const path of defaults) {
    const row = rowOf(html, path);
    assert.equal((row.match(/aria-hidden="true"/g) || []).length, 1, path);
    const m = /<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">(.*?)<\/svg>/.exec(row);
    assert.ok(m, path);
    assert.ok(row.indexOf('<svg') < row.indexOf('<span class="el"'), path);
    icons.add(m[1]);
  }
  assert.equal(icons.size, defaults.length);
  for (const path of ['groups/alpha/notes.md', 'knowledge/api/zeta.md']) {
    const row = rowOf(html, path);
    assert.equal(row.includes('<svg'), false, path);
    assert.equal(row.includes('aria-hidden'), false, path);
  }
});

test('sidebar shows knowledge decisions.md directly under overview.md with its label and kind class', async () => {
  const files = [
    { path: 'knowledge/api/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-04', summary: '', dead: false },
    { path: 'knowledge/api/decisions.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'decisions', date: '2026-01-04', summary: '', dead: false },
    { path: 'knowledge/api/aaa.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'aaa', date: '2026-01-04', summary: '', dead: false },
    { path: 'knowledge/api/zeta.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'zeta', date: '2026-01-05', summary: '', dead: false },
  ];
  const { B, listeners } = loadSidebar(files);
  await B.ready;
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  const html = B.sidebarHtml();
  assert.ok(html.includes('class="nv fr sys k-decisions" data-f="knowledge/api/decisions.md"'));
  assert.ok(html.includes('<span class="el">decisions.md</span><span class="tag">Quyết định</span>'));
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('data-f="knowledge/api/overview.md"') < at('data-f="knowledge/api/decisions.md"'));
  assert.ok(at('data-f="knowledge/api/decisions.md"') < at('data-f="knowledge/api/aaa.md"'));
  assert.ok(at('data-f="knowledge/api/aaa.md"') < at('data-f="knowledge/api/zeta.md"'));
});

test('sidebar shows knowledge decisions.md first when the repo has no overview.md', async () => {
  const files = [
    { path: 'knowledge/api/decisions.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'decisions', date: '2026-01-04', summary: '', dead: false },
    { path: 'knowledge/api/aaa.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'aaa', date: '2026-01-04', summary: '', dead: false },
    { path: 'knowledge/api/zeta.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'zeta', date: '2026-01-05', summary: '', dead: false },
  ];
  const { B, listeners } = loadSidebar(files);
  await B.ready;
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  const html = B.sidebarHtml();
  assert.ok(html.includes('class="nv fr sys k-decisions" data-f="knowledge/api/decisions.md"'));
  assert.ok(html.includes('<span class="el">decisions.md</span><span class="tag">Quyết định</span>'));
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('data-f="knowledge/api/decisions.md"') < at('data-f="knowledge/api/aaa.md"'));
  assert.ok(at('data-f="knowledge/api/aaa.md"') < at('data-f="knowledge/api/zeta.md"'));
});

const NESTED_FILES = [
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-01', summary: '', dead: false },
  { path: 'groups/alpha/sub/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-02', summary: '', dead: false },
  { path: 'knowledge/api/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-04', summary: '', dead: false },
  { path: 'knowledge/api/decisions.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'decisions', date: '2026-01-04', summary: '', dead: false },
  { path: 'knowledge/api/aaa.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'aaa', date: '2026-01-04', summary: '', dead: false },
  { path: 'knowledge/api/nested/decisions.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'decisions', date: '2026-01-05', summary: '', dead: false },
  { path: 'knowledge/api/nested/overview.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'overview', date: '2026-01-05', summary: '', dead: false },
  { path: 'knowledge/api/zeta.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'zeta', date: '2026-01-06', summary: '', dead: false },
];

test('nested notes named like default files render and sort as ordinary notes', async () => {
  const { B, listeners } = loadSidebar(NESTED_FILES);
  await B.ready;
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { tw: 'g:alpha' } }) } });
  click({ target: { closest: () => ({ dataset: { tw: 'k:alpha:api' } }) } });
  const html = B.sidebarHtml();
  for (const [path, name] of [['knowledge/api/nested/decisions.md', 'Decisions'], ['knowledge/api/nested/overview.md', 'Overview']]) {
    const row = rowOf(html, path);
    assert.equal(row.startsWith(`<button class="nv fr" data-f="${path}"`), true, path);
    assert.equal(row.includes('sys'), false, path);
    assert.equal(row.includes('<svg'), false, path);
    assert.equal(row.includes('<span class="tag">'), false, path);
    assert.ok(row.includes(`<span class="el">${name}</span><span class="num">`), path);
  }
  const groupRow = rowOf(html, 'groups/alpha/sub/group.json');
  assert.equal(groupRow.startsWith('<button class="nv fr" data-f="groups/alpha/sub/group.json"'), true);
  assert.equal(groupRow.includes('sys'), false);
  assert.equal(groupRow.includes('<svg'), false);
  assert.equal(groupRow.includes('<span class="tag">'), false);
  assert.ok(groupRow.includes('<span class="num">'));
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('data-f="groups/alpha/guide.md"') < at('data-f="groups/alpha/sub/group.json"'));
  assert.ok(at('>File khác<') < at('data-f="groups/alpha/sub/group.json"'));
  assert.ok(at('data-f="knowledge/api/overview.md"') < at('data-f="knowledge/api/decisions.md"'));
  assert.ok(at('data-f="knowledge/api/decisions.md"') < at('data-f="knowledge/api/aaa.md"'));
  assert.ok(at('data-f="knowledge/api/aaa.md"') < at('data-f="knowledge/api/nested/decisions.md"'));
  assert.ok(at('data-f="knowledge/api/nested/decisions.md"') < at('data-f="knowledge/api/nested/overview.md"'));
  assert.ok(at('data-f="knowledge/api/nested/overview.md"') < at('data-f="knowledge/api/zeta.md"'));
});

test('sidebar page has no theme toggle and follows the stored theme and storage sync', async () => {
  const page = readFileSync(new URL('./ui/sidebar.html', import.meta.url), 'utf8');
  assert.equal(page.includes('id="thm"'), false);
  assert.equal(page.includes('id="thmm"'), false);
  assert.ok(page.includes('<script src="theme.js"></script>'));
  for (const name of ['reader.html', 'tab.html']) {
    const other = readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8');
    assert.ok(other.includes('id="thm"'), name);
    assert.ok(other.includes('id="thmm"'), name);
  }
  const { B, document, storageData, triggerStorage } = loadSidebar([], undefined, { theme: 'forest' });
  await B.ready;
  assert.equal(document.documentElement.dataset.theme, 'forest');
  storageData.set('theme', 'paper');
  triggerStorage('theme');
  await new Promise(r => setImmediate(r));
  assert.equal(document.documentElement.dataset.theme, 'paper');
});

test('Học sidebar Theo ngày splits Chờ xử lý / Đã xong with badges, counts, tidy chip and month headers', async () => {
  const { B } = loadSidebar();
  await B.ready;
  B.setTab('learn');
  B.setLearnData({
    totalWaiting: 4,
    neverRun: false,
    days: [
      { day: '2026-12-29', kind: 'tidy', count: 4, waiting: 4, failed: 0, accepted: 0, rejected: 0, state: 'waiting' },
      { day: '2026-12-27', kind: 'learn', count: 12, waiting: 0, failed: 0, accepted: 7, rejected: 5, state: 'done' },
      { day: '2026-12-20', kind: 'learn', count: 1, waiting: 0, failed: 1, accepted: 0, rejected: 0, state: 'failed' },
      { day: '2026-11-30', kind: 'learn', count: 3, waiting: 0, failed: 0, accepted: 2, rejected: 1, state: 'done' },
    ],
    files: [],
  });
  const html = B.sidebarHtml();
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('<div class="sec-lbl">Chờ xử lý (2)</div>') > -1);
  assert.ok(at('<div class="sec-lbl">Đã xong (2)</div>') > -1);
  assert.ok(at('Chờ xử lý (2)') < at('Đã xong (2)'));
  assert.ok(at('data-learn-day="2026-12-29"') < at('data-learn-day="2026-12-20"'));
  assert.ok(at('Chờ xử lý (2)') < at('data-learn-day="2026-12-20"'));
  assert.ok(at('data-learn-day="2026-12-20"') < at('Đã xong (2)'));
  assert.ok(html.includes('<span class="kind-chip">Tidy</span>'));
  assert.ok(html.includes('4 chờ'));
  assert.ok(html.includes('4 mục'));
  assert.ok(html.includes('✓ 12'));
  assert.ok(html.includes('>lỗi<'));
  const rowOf = (day: string) => {
    const i = html.indexOf(`data-learn-day="${day}"`);
    return html.slice(html.lastIndexOf('<button', i), html.indexOf('</button>', i));
  };
  const doneRow = rowOf('2026-12-27');
  assert.ok(doneRow.includes('<span class="d1-acc num">+7 nhận</span><span class="d1-sep">·</span><span class="d1-rej num">×5 bỏ</span>'));
  const doneRow2 = rowOf('2026-11-30');
  assert.ok(doneRow2.includes('<span class="d1-acc num">+2 nhận</span><span class="d1-sep">·</span><span class="d1-rej num">×1 bỏ</span>'));
  const waitRow = rowOf('2026-12-29');
  assert.ok(waitRow.includes('<span>4 mục</span>'));
  assert.equal(waitRow.includes('d1-acc'), false);
  const failedRow = rowOf('2026-12-20');
  assert.ok(failedRow.includes('<span class="rstat err num">lỗi</span>'));
  assert.ok(failedRow.includes('<span>0 nhận · 0 bỏ</span>'));
  assert.equal(failedRow.includes('d1-acc'), false);
  assert.ok(html.includes('Tháng 12/2026'));
  assert.ok(html.includes('Tháng 11/2026'));
  assert.ok(at('data-learn-day="2026-12-27"') < at('data-learn-day="2026-11-30"'));
  assert.ok(at('Tháng 11/2026') < at('data-learn-day="2026-11-30"'));
});

test('Học sidebar prioritizes the lỗi badge for a failed day with waiting lines and keeps it under Chờ xử lý', async () => {
  const { B } = loadSidebar();
  await B.ready;
  B.setTab('learn');
  B.setLearnData({
    totalWaiting: 5,
    neverRun: false,
    days: [
      { day: '2026-12-28', kind: 'learn', count: 3, waiting: 2, failed: 1, accepted: 0, rejected: 0, state: 'failed' },
      { day: '2026-12-27', kind: 'learn', count: 2, waiting: 2, failed: 0, accepted: 0, rejected: 0, state: 'waiting' },
      { day: '2026-12-26', kind: 'learn', count: 2, waiting: 0, failed: 0, accepted: 2, rejected: 0, state: 'done' },
    ],
    files: [],
  });
  const html = B.sidebarHtml();
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('<div class="sec-lbl">Chờ xử lý (2)</div>') > -1);
  assert.ok(at('<div class="sec-lbl">Đã xong (1)</div>') > -1);
  assert.ok(at('Chờ xử lý (2)') < at('data-learn-day="2026-12-28"'));
  assert.ok(at('data-learn-day="2026-12-28"') < at('data-learn-day="2026-12-27"'));
  assert.ok(at('data-learn-day="2026-12-27"') < at('Đã xong (1)'));
  const failedAt = html.indexOf('data-learn-day="2026-12-28"');
  const failedRow = html.slice(html.lastIndexOf('<button', failedAt), html.indexOf('</button>', failedAt));
  assert.match(failedRow, /class="[^"]*\berr\b/);
  assert.ok(failedRow.includes('<span class="rstat err num">lỗi</span>'));
  assert.equal(failedRow.includes('rstat wait'), false);
  assert.equal(failedRow.includes('chờ'), false);
  const waitingRow = (() => {
    const at27 = html.indexOf('data-learn-day="2026-12-27"');
    return html.slice(html.lastIndexOf('<button', at27), html.indexOf('</button>', at27));
  })();
  assert.ok(waitingRow.includes('2 chờ'));
});

const learnDayList = (count: number, pendingAt: number[]): Array<Record<string, unknown>> =>
  Array.from({ length: count }, (_, i) => {
    const day = new Date(Date.UTC(2026, 11, 31) - i * 86400000).toISOString().slice(0, 10);
    return pendingAt.includes(i)
      ? { day, kind: 'learn', count: 2, waiting: 2, failed: 0, accepted: 0, rejected: 0, state: 'waiting' }
      : { day, kind: 'learn', count: 1, waiting: 0, failed: 0, accepted: 1, rejected: 0, state: 'done' };
  });
const dayButtonCount = (html: string) => (html.match(/data-learn-day="/g) || []).length;

test('Học sidebar always lists a pending day older than the newest page and keeps Xem thêm counts coherent', async () => {
  const days = learnDayList(35, [33]);
  const { B, listeners } = loadSidebar();
  await B.ready;
  B.setTab('learn');
  B.setLearnData({ totalWaiting: 2, neverRun: false, days, files: [] });
  let html = B.sidebarHtml();
  const oldDay = String(days[33].day);
  assert.ok(html.includes(`data-learn-day="${oldDay}"`));
  assert.ok(html.includes('data-learn-day="' + String(days[0].day) + '"'));
  const oldAt = html.indexOf(`data-learn-day="${oldDay}"`);
  const oldRow = html.slice(html.lastIndexOf('<button', oldAt), html.indexOf('</button>', oldAt));
  assert.ok(oldRow.includes('2 chờ'));
  assert.ok(html.includes('<div class="sec-lbl">Chờ xử lý (1)</div>'));
  assert.ok(html.includes('<div class="sec-lbl">Đã xong (30)</div>'));
  assert.ok(html.includes('Xem thêm (4)'));
  assert.equal(dayButtonCount(html), 31);

  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { learnMoreDays: '1' } }) } });
  html = B.sidebarHtml();
  const shownDays = [...html.matchAll(/data-learn-day="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(shownDays).size, shownDays.length);
  assert.equal(shownDays.length, 35);
  assert.ok(html.includes('<div class="sec-lbl">Chờ xử lý (1)</div>'));
  assert.ok(html.includes('<div class="sec-lbl">Đã xong (34)</div>'));
  assert.equal(html.includes('Xem thêm'), false);
});

test('Học sidebar keeps 30 day buttons and Xem thêm (5) when the newest of 35 days is pending', async () => {
  const days = learnDayList(35, [0]);
  const { B } = loadSidebar();
  await B.ready;
  B.setTab('learn');
  B.setLearnData({ totalWaiting: 2, neverRun: false, days, files: [] });
  const html = B.sidebarHtml();
  assert.equal(dayButtonCount(html), 30);
  assert.ok(html.includes('<div class="sec-lbl">Chờ xử lý (1)</div>'));
  assert.ok(html.includes('<div class="sec-lbl">Đã xong (29)</div>'));
  assert.ok(html.includes('Xem thêm (5)'));
});

test('Học sidebar Theo file pins me.md, groups guide first with flattened howto names, hides empty files, and filters by group', async () => {
  const learnFiles = [
    { target: 'me.md', kind: 'me', count: 16, unapproved: 3 },
    { target: 'groups/cds/guide.md', kind: 'guide', count: 5, unapproved: 6 },
    { target: 'groups/cds/howto/git-and-pr.md', kind: 'howto', count: 5, unapproved: 1 },
    { target: 'groups/cds/howto/overview-maintenance.md', kind: 'howto', count: 0, unapproved: 1 },
    { target: 'groups/framework/guide.md', kind: 'guide', count: 8, unapproved: 1 },
    { target: 'groups/framework/howto/code-and-gates.md', kind: 'howto', count: 1, unapproved: 0 },
    { target: 'groups/framework/howto/docs.md', kind: 'howto', count: 1, unapproved: 1 },
    { target: 'groups/framework/howto/empty.md', kind: 'howto', count: 0, unapproved: 0 },
  ];
  const { B, el, listeners } = loadSidebar();
  await B.ready;
  B.setTab('learn');
  B.setLearnData({ totalWaiting: 0, neverRun: false, days: [], files: learnFiles });
  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  let html = B.sidebarHtml();
  const at = (s: string) => html.indexOf(s);

  assert.ok(el('#sg').innerHTML.includes('<option value="__me__"'));
  assert.ok(el('#sg').innerHTML.includes('Hồ sơ (me.md)'));
  assert.ok(html.includes('class="nv lr-file sys k-me" data-learn-file="me.md"'));
  assert.ok(html.includes('<span class="tag-mini">Hồ sơ</span>'));
  assert.ok(html.includes('data-ltw="lg:cds"'));
  assert.ok(html.includes('data-ltw="lg:framework"'));
  assert.ok(at('data-learn-file="me.md"') < at('data-ltw="lg:cds"'));
  assert.ok(at('data-learn-file="groups/cds/guide.md"') < at('data-learn-file="groups/cds/howto/git-and-pr.md"'));
  assert.ok(at('data-learn-file="groups/cds/howto/git-and-pr.md"') < at('data-learn-file="groups/cds/howto/overview-maintenance.md"'));
  assert.ok(html.includes('<span class="el">Git and pr</span>'));
  assert.ok(html.includes('title="groups/cds/howto/git-and-pr.md"'));
  assert.equal(html.includes('>Howto<'), false);
  assert.equal(html.includes('data-learn-file="groups/framework/howto/empty.md"'), false);
  assert.ok(html.includes('<span class="unapp-dot" title="Có sửa ngoài tab Học"></span>'));
  const cdsGuideRow = html.slice(html.lastIndexOf('<button', html.indexOf('data-learn-file="groups/cds/guide.md"')), html.indexOf('</button>', html.indexOf('data-learn-file="groups/cds/guide.md"')));
  assert.ok(cdsGuideRow.includes('<span class="tag-mini">Hướng dẫn</span>'));

  click({ target: { closest: () => ({ dataset: { ltw: 'lg:cds' } }) } });
  html = B.sidebarHtml();
  assert.ok(html.includes('data-ltw="lg:cds" aria-expanded="false"'));
  assert.equal(html.includes('data-learn-file="groups/cds/guide.md"'), false);
  click({ target: { closest: () => ({ dataset: { ltw: 'lg:cds' } }) } });
  assert.ok(B.sidebarHtml().includes('data-learn-file="groups/cds/guide.md"'));

  listeners.get('change')[0]({ target: { id: 'sg', value: 'cds' } });
  let filtered = B.sidebarHtml();
  assert.ok(filtered.includes('data-learn-file="me.md"'));
  assert.ok(filtered.includes('data-learn-file="groups/cds/guide.md"'));
  assert.ok(filtered.includes('data-learn-file="groups/cds/howto/git-and-pr.md"'));
  assert.equal(filtered.includes('groups/framework/guide.md'), false);
  assert.equal(filtered.includes('data-ltw="lg:cds"'), false);
  assert.ok(filtered.indexOf('data-learn-file="me.md"') < filtered.indexOf('data-learn-file="groups/cds/guide.md"'));

  listeners.get('change')[0]({ target: { id: 'sg', value: '__me__' } });
  filtered = B.sidebarHtml();
  assert.ok(filtered.includes('data-learn-file="me.md"'));
  assert.equal(filtered.includes('groups/cds/guide.md'), false);
  assert.equal(filtered.includes('groups/framework/guide.md'), false);
});

test('sidebar updates #sq placeholder per tab, expands parents on bank.open, and highlights learn search matches', async () => {
  const { B, el, listeners, pluginListeners } = loadSidebar(SAMPLE_FILES);
  await B.ready;
  assert.equal(el('#sq').placeholder, 'Tìm file, nội dung');
  B.setTab('learn');
  assert.equal(el('#sq').placeholder, 'Tìm đề xuất Học');

  listeners.get('input')[0]({ target: { id: 'sq', value: 'health' } });
  B.setLearnResults({
    total: 1,
    results: [{ day: '2026-12-25', number: 4, op: 'add', status: 'waiting', title: 'Check Health <x>', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'run health check' }],
  });
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-learn-num="4"'));
  assert.ok(html.includes('<mark>Health</mark>'));
  assert.ok(html.includes('<mark>health</mark>'));
  assert.ok(html.includes('&lt;x&gt;'));

  pluginListeners.get('bank.open')!({ path: 'knowledge/api/overview.md', id: 'p1' });
  assert.equal(B.getState().tab, 'bank');
  assert.ok(B.getState().open.includes('g:alpha'));
  assert.ok(B.getState().open.includes('k:alpha:api'));
  assert.equal(B.getState().current, 'knowledge/api/overview.md');
});

test('sidebar surfaces a learnDays failure in the error banner instead of showing no Học days', async () => {
  const { B, el } = loadSidebar(SAMPLE_FILES, async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: SAMPLE_FILES };
    if (name === 'learnDays') throw Object.assign(new Error('learn index unreadable'), { code: 'unknown_error' });
    return { results: [], total: 0 };
  });
  await B.ready;
  assert.match(el('#err').textContent, /learn index unreadable/);
  B.setTab('learn');
  assert.equal(B.sidebarHtml().includes('Chưa có lần học nào.'), true);
});

test('Học sidebar renders healthy days, the waiting badge and a damaged day marked lỗi', async () => {
  const learnData = {
    unchanged: false,
    rev: 'l2',
    pollMs: 60000,
    totalWaiting: 2,
    neverRun: false,
    days: [
      { day: '2026-12-29', kind: 'learn', count: 2, waiting: 2, failed: 0, accepted: 0, rejected: 0, state: 'waiting' },
      { day: '2026-12-27', kind: 'learn', count: 1, waiting: 0, failed: 0, accepted: 1, rejected: 0, state: 'done' },
      { day: '2026-12-19', kind: 'learn', count: 0, waiting: 0, failed: 1, accepted: 0, rejected: 0, state: 'failed' },
    ],
    files: [],
  };
  const { B, el } = loadSidebar(SAMPLE_FILES, async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: SAMPLE_FILES };
    if (name === 'learnDays') return learnData;
    return { results: [], total: 0 };
  });
  await B.ready;
  B.setTab('learn');
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-learn-day="2026-12-29"'));
  assert.ok(html.includes('data-learn-day="2026-12-27"'));
  const at = html.indexOf('data-learn-day="2026-12-19"');
  assert.notEqual(at, -1);
  assert.ok(html.slice(html.lastIndexOf('<button', at), html.indexOf('</button>', at)).includes('>lỗi<'));
  assert.equal(html.includes('Chưa có lần học nào'), false);
  assert.equal(el('#lbdg').textContent, '2');
  assert.equal(el('#lbdg').hidden, false);
});

const MIX_FILES = [
  { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-06', summary: '', dead: false },
  { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', summary: '', dead: false },
  { path: 'knowledge/global/conventions.md', kind: 'knowledge', group: '', repo: 'global', name: 'conventions', date: '2026-01-05', summary: '', dead: false },
];
const MIX_LEARN_DAYS = {
  unchanged: false,
  rev: 'l1',
  pollMs: 60000,
  totalWaiting: 1,
  neverRun: false,
  days: [{ day: '2026-12-25', kind: 'learn', count: 1, waiting: 1, failed: 0, accepted: 0, rejected: 0, state: 'waiting' }],
  files: [
    { target: 'me.md', kind: 'me', count: 2, unapproved: 0 },
    { target: 'groups/alpha/guide.md', kind: 'guide', count: 1, unapproved: 0 },
  ],
};
const mixRequest = (calls: Array<{ name: string; input: JsonObject }>): RequestImpl => async (name, input) => {
  calls.push({ name, input });
  if (name === 'files') return { rev: '1', pollMs: 60000, files: MIX_FILES };
  if (name === 'learnDays') return MIX_LEARN_DAYS;
  if (name === 'learnSearch') return { total: 1, results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: 'Learn alpha', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'alpha' }] };
  if (name === 'bankSearch') return { total: 1, results: [{ path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', before: '', hit: 'alpha', after: '' }] };
  return { results: [], total: 0 };
};
const switchTab = (click: FakeListener, stab: 'bank' | 'learn') => click({ target: { closest: () => ({ dataset: { stab } }) } });

test('a Học __me__ filter does not carry into Bank files or bank search', async () => {
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const { B, el, listeners } = loadSidebar([], mixRequest(calls));
  await B.ready;
  const click = listeners.get('click')[0];
  const change = listeners.get('change')[0];
  switchTab(click, 'learn');
  click({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  change({ target: { id: 'sg', value: '__me__' } });
  assert.equal(B.getState().learnGroup, '__me__');
  assert.equal(B.sidebarHtml().includes('data-learn-file="groups/alpha/guide.md"'), false);

  listeners.get('input')[0]({ target: { id: 'sq', value: 'alpha' } });
  switchTab(click, 'bank');
  await new Promise(r => setImmediate(r));
  assert.equal(B.getState().tab, 'bank');
  assert.equal(B.getState().bankGroup, '');
  assert.equal(B.getState().group, '');
  const bankCall = calls.filter(c => c.name === 'bankSearch').pop();
  assert.equal(bankCall?.input.q, 'alpha');
  assert.equal(bankCall?.input.group, '');
  assert.ok(B.sidebarHtml().includes('data-f="groups/alpha/guide.md"'));

  listeners.get('input')[0]({ target: { id: 'sq', value: '' } });
  await B.refresh(true);
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-tw="g:alpha"'));
  assert.ok(html.includes('data-tw="g:global"'));
  assert.ok(el('#sg').innerHTML.includes('<option value="" selected>Tất cả nhóm</option>'));
  assert.equal(el('#sg').innerHTML.includes('selected>Hồ sơ'), false);
});

test('a Bank global filter does not hide Học files or filter Học search', async () => {
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const { B, el, listeners } = loadSidebar([], mixRequest(calls));
  await B.ready;
  const click = listeners.get('click')[0];
  const change = listeners.get('change')[0];
  change({ target: { id: 'sg', value: 'global' } });
  assert.equal(B.getState().bankGroup, 'global');
  switchTab(click, 'learn');
  click({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-learn-file="me.md"'));
  assert.ok(html.includes('data-learn-file="groups/alpha/guide.md"'));
  assert.equal(el('#sg').innerHTML.includes('<option value="global"'), false);
  assert.equal(B.getState().learnGroup, '');

  listeners.get('input')[0]({ target: { id: 'sq', value: 'alpha' } });
  await B.refresh(true);
  const learnCall = calls.filter(c => c.name === 'learnSearch').pop();
  assert.equal(learnCall?.input.q, 'alpha');
  assert.equal(learnCall?.input.group, '');
  assert.ok(B.sidebarHtml().includes('data-learn-num="1"'));
});

test('each tab keeps its own group filter, both are persisted, and a legacy group restores for the saved tab only', async () => {
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const { B, listeners, storageData } = loadSidebar([], mixRequest(calls));
  await B.ready;
  const click = listeners.get('click')[0];
  const change = listeners.get('change')[0];
  change({ target: { id: 'sg', value: 'global' } });
  switchTab(click, 'learn');
  click({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  change({ target: { id: 'sg', value: '__me__' } });
  assert.equal(B.getState().bankGroup, 'global');
  assert.equal(B.getState().learnGroup, '__me__');
  assert.equal(B.getState().group, '__me__');
  const saved = storageData.get('state:sidebar') as JsonObject;
  assert.equal(saved.bankGroup, 'global');
  assert.equal(saved.learnGroup, '__me__');

  switchTab(click, 'bank');
  assert.equal(B.getState().group, 'global');
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-tw="k:global:global"'));
  assert.equal(html.includes('data-tw="g:alpha"'), false);

  const reloaded = loadSidebar([], mixRequest([]), { 'state:sidebar': saved });
  await reloaded.B.ready;
  assert.equal(reloaded.B.getState().bankGroup, 'global');
  assert.equal(reloaded.B.getState().learnGroup, '__me__');

  const legacy = loadSidebar([], mixRequest([]), { 'state:sidebar': { tab: 'learn', group: '__me__' } });
  await legacy.B.ready;
  assert.equal(legacy.B.getState().learnGroup, '__me__');
  assert.equal(legacy.B.getState().bankGroup, '');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test('sidebar discards a stale learn search response after the group changes and runs the new group search', async () => {
  const calls: Array<{ q: string; group: string }> = [];
  const pending: Array<(value: unknown) => void> = [];
  const { B, listeners } = loadSidebar([], async (name, input) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: MIX_FILES };
    if (name === 'learnDays') return MIX_LEARN_DAYS;
    if (name === 'learnSearch') {
      calls.push({ q: String(input.q ?? ''), group: String(input.group ?? '') });
      const d = deferred<unknown>();
      pending.push(d.resolve);
      return d.promise;
    }
    return { results: [], total: 0 };
  });
  await B.ready;
  const click = listeners.get('click')[0];
  const change = listeners.get('change')[0];
  switchTab(click, 'learn');
  listeners.get('input')[0]({ target: { id: 'sq', value: 'needle' } });
  const first = B.refresh(true);
  await new Promise(r => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].group, '');

  change({ target: { id: 'sg', value: '__me__' } });
  assert.equal(B.getState().learnGroup, '__me__');
  pending[0]({ total: 1, results: [{ day: '2026-12-25', number: 9, op: 'add', status: 'waiting', title: 'Old alpha hit', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'stale' }] });
  await new Promise(r => setImmediate(r));
  assert.equal(B.sidebarHtml().includes('data-learn-num="9"'), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].q, 'needle');
  assert.equal(calls[1].group, '__me__');

  pending[1]({ total: 1, results: [{ day: '2026-12-25', number: 7, op: 'add', status: 'waiting', title: 'Me hit', target: 'me.md', group: 'me', snippet: 'needle' }] });
  await first;
  const html = B.sidebarHtml();
  assert.ok(html.includes('data-learn-num="7"'));
  assert.equal(html.includes('data-learn-num="9"'), false);
});

test('sidebar discards a stale bank search response after switching tab and runs the learn search', async () => {
  const calls: Array<{ name: string; q: string; group: string }> = [];
  const pending: Array<(value: unknown) => void> = [];
  const { B, listeners } = loadSidebar([], async (name, input) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: MIX_FILES };
    if (name === 'learnDays') return MIX_LEARN_DAYS;
    if (name === 'bankSearch' || name === 'learnSearch') {
      calls.push({ name, q: String(input.q ?? ''), group: String(input.group ?? '') });
      const d = deferred<unknown>();
      pending.push(d.resolve);
      return d.promise;
    }
    return { results: [], total: 0 };
  });
  await B.ready;
  const click = listeners.get('click')[0];
  listeners.get('input')[0]({ target: { id: 'sq', value: 'needle' } });
  const first = B.refresh(true);
  await new Promise(r => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'bankSearch');

  switchTab(click, 'learn');
  pending[0]({ total: 1, results: [{ path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', before: '', hit: 'needle', after: '' }] });
  await new Promise(r => setImmediate(r));
  assert.equal(B.sidebarHtml().includes('data-f="groups/alpha/guide.md"'), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].name, 'learnSearch');
  assert.equal(calls[1].group, '');

  pending[1]({ total: 1, results: [{ day: '2026-12-25', number: 3, op: 'add', status: 'waiting', title: 'Learn needle', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'needle' }] });
  await first;
  assert.ok(B.sidebarHtml().includes('data-learn-num="3"'));
});

test('sidebar keydown moves focus between #sq and #slist items with ArrowDown and ArrowUp', async () => {
  const { B, document, el, listeners } = loadSidebar(SAMPLE_FILES);
  await B.ready;
  const focused: string[] = [];
  const prevented: number[] = [];
  const item0 = { focus: () => focused.push('item0'), closest: () => item0 };
  const item1 = { focus: () => focused.push('item1'), closest: () => item1 };
  const sq = el('#sq');
  sq.focus = () => focused.push('sq');
  (document as any).querySelector = (s: string) => (s.includes('#slist button') ? item0 : s.startsWith('#') ? el(s) : null);
  (document as any).querySelectorAll = (s: string) => (s.includes('#slist button') ? [item0, item1] : []);

  const keydown = listeners.get('keydown')[0] as (e: any) => void;
  keydown({ key: 'ArrowDown', target: { id: 'sq' }, preventDefault: () => prevented.push(1) });
  keydown({ key: 'ArrowDown', target: { closest: () => item0 }, preventDefault: () => prevented.push(2) });
  keydown({ key: 'ArrowUp', target: { closest: () => item1 }, preventDefault: () => prevented.push(3) });
  keydown({ key: 'ArrowUp', target: { closest: () => item0 }, preventDefault: () => prevented.push(4) });

  assert.deepEqual(focused, ['item0', 'item1', 'item0', 'sq']);
  assert.deepEqual(prevented, [1, 2, 3, 4]);
});

test('sidebar reopens a manually collapsed Học group on external bank.learn file navigation and reveals item', async () => {
  const learnData = {
    rev: '1',
    days: [],
    totalWaiting: 0,
    files: [
      { target: 'groups/alpha/guide.md', kind: 'guide', count: 2, waiting: 0, unapproved: 0 },
    ],
  };
  const { B, el, listeners, pluginListeners } = loadSidebar(SAMPLE_FILES, async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: SAMPLE_FILES };
    if (name === 'learnDays') return learnData;
    return { results: [], total: 0 };
  });
  await B.ready;

  const fireClick = (dataset: Record<string, string>) => {
    const btn = { dataset, matches: () => false };
    for (const fn of listeners.get('click')) (fn as any)({ target: { closest: () => btn } });
  };

  fireClick({ stab: 'learn' });
  fireClick({ lmode: 'files' });
  assert.ok(el('#slist').innerHTML.includes('groups/alpha/guide.md'));

  fireClick({ ltw: 'lg:alpha' });
  assert.equal(el('#slist').innerHTML.includes('groups/alpha/guide.md'), false, 'manual collapse hides group');

  let revealed = 0;
  (el('#slist') as any).querySelector = (sel: string) => (sel === '[aria-current="true"]' ? { scrollIntoView: () => { revealed += 1; } } : null);

  pluginListeners.get('bank.learn')!({ mode: 'file', key: 'groups/alpha/guide.md', id: 'nav-1' });
  assert.ok(el('#slist').innerHTML.includes('groups/alpha/guide.md'), 'external navigation reopens collapsed group');
  assert.ok(el('#slist').innerHTML.includes('aria-current="true"'));
  assert.equal(revealed, 1);

  fireClick({ ltw: 'lg:alpha' });
  assert.equal(el('#slist').innerHTML.includes('groups/alpha/guide.md'), false, 'manual collapse still works after reopen');
});

test('sidebar clears old search results immediately when switching group while the new search is pending or fails', async () => {
  const pending: Array<{ reject: (e: Error) => void; resolve: (v: unknown) => void }> = [];
  const { B, el, listeners } = loadSidebar([], async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: MIX_FILES };
    if (name === 'learnDays') return MIX_LEARN_DAYS;
    if (name === 'learnSearch') {
      if (pending.length === 0) {
        pending.push({ resolve: () => {}, reject: () => {} });
        return { total: 1, results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: 'Alpha hit', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'needle' }] };
      }
      return new Promise((resolve, reject) => { pending.push({ resolve, reject }); });
    }
    return { results: [], total: 0 };
  });
  await B.ready;
  const click = listeners.get('click')[0];
  const change = listeners.get('change')[0];
  switchTab(click, 'learn');
  listeners.get('input')[0]({ target: { id: 'sq', value: 'needle' } });
  await B.refresh(true);
  assert.ok(el('#slist').innerHTML.includes('data-learn-num="1"'));

  change({ target: { id: 'sg', value: '__me__' } });
  assert.equal(el('#slist').innerHTML.includes('data-learn-num="1"'), false, 'stale result cleared while new search is pending');

  await new Promise(r => setImmediate(r));
  pending[1].reject(new Error('search unavailable'));
  await new Promise(r => setImmediate(r));
  assert.equal(el('#slist').innerHTML.includes('data-learn-num="1"'), false, 'stale result stays cleared when new search fails');
  assert.match(el('#err').textContent, /search unavailable/);
});

test('sidebar Enter on a Học day row and a background refresh keep focus on that row so arrow keys keep moving', async () => {
  const day = (d: string) => ({ day: d, kind: 'learn', count: 1, waiting: 0, failed: 0, accepted: 1, rejected: 0, state: 'done' });
  const learnDays = {
    unchanged: false,
    rev: 'l1',
    pollMs: 60000,
    totalWaiting: 0,
    neverRun: false,
    days: [day('2026-12-25'), day('2026-12-24'), day('2026-12-23')],
    files: [],
  };
  const { B, document, el, listeners } = loadSidebar([], async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
    if (name === 'learnDays') return learnDays;
    if (name === 'openLearn') return {};
    return { results: [], total: 0 };
  });
  await B.ready;
  B.setTab('learn');
  const list = focusableList(el, document);

  const row = list.find('[data-learn-day="2026-12-25"]');
  assert.ok(row, 'day row rendered');
  row.focus();
  assert.equal(document.activeElement, row);

  const click = listeners.get('click')[0] as (e: any) => void;
  click({ target: { closest: () => row } });
  assert.equal((document.activeElement as any)?.dataset.learnDay, '2026-12-25', 'Enter on the day row keeps focus on that row');

  B.setLearnData({ ...learnDays, days: [...learnDays.days] });
  assert.equal((document.activeElement as any)?.dataset.learnDay, '2026-12-25', 'a background refresh keeps focus on the active row');

  const keydown = listeners.get('keydown')[0] as (e: any) => void;
  keydown({ key: 'ArrowDown', target: document.activeElement, preventDefault() {} });
  assert.equal((document.activeElement as any)?.dataset.learnDay, '2026-12-24', 'ArrowDown moves from the preserved row');

  const fileDays = {
    ...learnDays,
    files: [
      { target: 'groups/alpha/guide.md', kind: 'guide', count: 2, waiting: 0, unapproved: 0 },
      { target: 'groups/beta/howto/deploy.md', kind: 'howto', count: 1, waiting: 0, unapproved: 0 },
    ],
  };
  B.setLearnData(fileDays);
  click({ target: { closest: () => ({ dataset: { lmode: 'files' }, matches: () => false }) } });
  const fileRow = list.find('[data-learn-file="groups/alpha/guide.md"]');
  assert.ok(fileRow, 'Theo file row rendered');
  fileRow.focus();
  click({ target: { closest: () => fileRow } });
  assert.equal((document.activeElement as any)?.dataset.learnFile, 'groups/alpha/guide.md', 'Enter on a Theo file row keeps focus on that row');

  const groupToggle = list.find('[data-ltw="lg:beta"]');
  assert.ok(groupToggle, 'Theo file group toggle rendered');
  groupToggle.focus();
  click({ target: { closest: () => groupToggle } });
  assert.equal((document.activeElement as any)?.dataset.ltw, 'lg:beta', 'Enter on a group toggle keeps focus on that toggle');
});

test('sidebar still renders fetched Bank files and restores scroll when learnDays fails on startup', async () => {
  const { B, el } = loadSidebar([], async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: SAMPLE_FILES };
    if (name === 'learnDays') throw new Error('learn index unreadable');
    return { results: [], total: 0 };
  }, { 'state:sidebar': { tab: 'bank', scroll: 120 } });
  await B.ready;
  assert.match(el('#err').textContent, /learn index unreadable/);
  assert.ok(el('#slist').innerHTML.includes('data-tw="g:alpha"'), 'fetched Bank files should render despite learnDays failure');
  assert.equal(el('#slist').scrollTop, 120);
});
