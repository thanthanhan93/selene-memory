import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type JsonObject = Record<string, unknown>;
type PluginListener = (payload: JsonObject) => void;

interface UiEl {
  id?: string;
  innerHTML: string;
  value: string;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  scrollTop: number;
  scrollLeft: number;
  scrollHeight?: number;
  clientHeight?: number;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Record<string, Array<(e: any) => void>>;
  classList: { add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void };
  setAttribute(k: string, v: unknown): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  addEventListener(type: string, fn: (e: any) => void): void;
  fireEvent(type: string, e?: any): void;
  contains(target: unknown): boolean;
  focus(): void;
  getBoundingClientRect(): { top: number };
  scrollIntoView(opts?: unknown): void;
  querySelector: (s: string) => unknown;
  querySelectorAll: (s: string) => UiEl[];
  offsetTop?: number;
  [key: string]: unknown;
}

const DOC_URL = 'file:///bank/reader.html';

function makeDom() {
  const els = new Map<string, UiEl>();
  const headings = new Map<string, UiEl>();
  const offsets = new Map<string, number>();
  let activeElement: UiEl | null = null;
  let bodyEl: UiEl | null = null;

  function headingOf(id: string): UiEl {
    const node = makeNode(id);
    let offset = offsets.get(id) ?? (60 + offsets.size * 100);
    offsets.set(id, offset);
    Object.defineProperty(node, 'offsetTop', {
      get: () => offset,
      set: (v: number) => { offset = v; offsets.set(id, v); },
    });
    node.getBoundingClientRect = () => ({ top: offset - (el('#rmain').scrollTop || 0) });
    node.scrollIntoView = () => {
      const main = el('#rmain');
      const max = typeof main.scrollHeight === 'number' && typeof main.clientHeight === 'number'
        ? Math.max(0, main.scrollHeight - main.clientHeight)
        : Infinity;
      main.scrollTop = Math.min(offset, max);
    };
    return node;
  }

  function makeNode(id: string): UiEl {
    const classes = new Set<string>();
    const attrs: Record<string, string> = {};
    const listeners: Record<string, Array<(e: any) => void>> = {};
    let html = '';
    let ownHeadings: UiEl[] = [];
    let ownAnchors: UiEl[] = [];
    const node: UiEl = {
      id,
      innerHTML: '',
      value: '',
      textContent: '',
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollLeft: 0,
      dataset: {},
      attrs,
      listeners,
      classList: {
        add(c: string) { classes.add(c); },
        remove(c: string) { classes.delete(c); },
        toggle(c: string, f?: boolean) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
      },
      setAttribute(k: string, v: unknown) { attrs[k] = String(v); },
      getAttribute(k: string) { return Object.hasOwn(attrs, k) ? attrs[k] : null; },
      removeAttribute(k: string) { delete attrs[k]; },
      addEventListener(type: string, fn: (e: any) => void) { (listeners[type] ||= []).push(fn); },
      fireEvent(type: string, e: any = {}) { for (const fn of listeners[type] || []) fn(e); },
      contains(target: unknown) { return target === node; },
      focus() { activeElement = node; },
      getBoundingClientRect: () => ({ top: 0 }),
      scrollIntoView() {},
      querySelector: () => null,
      querySelectorAll: (s: string) => (s.includes('h2') ? ownHeadings : s.includes('a[data-toc]') ? ownAnchors : []),
    };
    Object.defineProperty(node, 'innerHTML', {
      get() { return html; },
      set(v: string) {
        if (activeElement && (ownHeadings.includes(activeElement) || ownAnchors.includes(activeElement))) activeElement = bodyEl;
        html = String(v);
        ownHeadings = [...html.matchAll(/<h[23][^>]*\sid="([^"]+)"/g)].map(m => headingOf(m[1]));
        ownAnchors = [...html.matchAll(/<a\b[^>]*\bdata-toc="([^"]*)"[^>]*>/g)].map(m => {
          const a = makeNode('');
          a.dataset.toc = m[1];
          return a;
        });
        if (id === '#rmain') {
          headings.clear();
          for (const h of ownHeadings) if (typeof h.id === 'string') headings.set(h.id, h);
        }
      },
    });
    return node;
  }

  function el(id: string): UiEl {
    let node = els.get(id);
    if (!node) {
      node = makeNode(id);
      els.set(id, node);
    }
    return node;
  }
  const body = makeNode('body');
  bodyEl = body;
  activeElement = body;
  const back = { disabled: true, dataset: { nav: 'back' } };
  const fwd = { disabled: true, dataset: { nav: 'forward' } };
  const modeBtn = (m: 'doc' | 'raw') => {
    const btn: Record<string, unknown> = { dataset: { rmode: m }, 'aria-pressed': m === 'doc' ? 'true' : 'false' };
    btn.setAttribute = (k: string, v: unknown) => { btn[k] = v; };
    return btn;
  };
  const rmodeButtons = { doc: modeBtn('doc'), raw: modeBtn('raw') };
  const clickListeners: Array<(e: any) => void> = [];
  const docListeners: Record<string, Array<(e: any) => void>> = {};
  let hash = '';
  const location = {
    get hash() { return hash; },
    set hash(v: string) { hash = v; },
    get href() { return `${DOC_URL}${hash}`; },
  };
  const historyEntries: string[] = [''];
  let historyIndex = 0;
  const winListeners: Record<string, Array<(e: any) => void>> = {};
  class FakeEvent {
    type: string;
    constructor(type: string) { this.type = type; }
  }
  class FakeHashChangeEvent extends FakeEvent {
    oldURL: string;
    newURL: string;
    constructor(type: string, init: { oldURL?: string; newURL?: string } = {}) {
      super(type);
      this.oldURL = init.oldURL ?? '';
      this.newURL = init.newURL ?? '';
    }
  }
  const fireHashChange = (oldURL: string, newURL: string) => {
    const ev = new FakeHashChangeEvent('hashchange', { oldURL, newURL });
    for (const fn of winListeners.hashchange || []) fn(ev);
  };
  const hashOf = (url: string) => (url.includes('#') ? new URL(url, DOC_URL).hash : '');
  const history = {
    get length() { return historyEntries.length; },
    pushState(_state: unknown, _title: string, url?: string) {
      if (typeof url !== 'string') return;
      historyEntries.splice(historyIndex + 1);
      historyEntries.push(hashOf(url));
      historyIndex = historyEntries.length - 1;
      location.hash = historyEntries[historyIndex];
    },
    replaceState(_state: unknown, _title: string, url?: string) {
      if (typeof url !== 'string') return;
      historyEntries[historyIndex] = hashOf(url);
      location.hash = historyEntries[historyIndex];
    },
    back() {
      if (historyIndex <= 0) return;
      const oldURL = location.href;
      historyIndex -= 1;
      location.hash = historyEntries[historyIndex];
      fireHashChange(oldURL, location.href);
    },
    forward() {
      if (historyIndex >= historyEntries.length - 1) return;
      const oldURL = location.href;
      historyIndex += 1;
      location.hash = historyEntries[historyIndex];
      fireHashChange(oldURL, location.href);
    },
  };
  const windowEvents = {
    Event: FakeEvent,
    HashChangeEvent: FakeHashChangeEvent,
    addEventListener(type: string, fn: (e: any) => void) { (winListeners[type] ||= []).push(fn); },
    dispatchEvent(ev: { type?: string }) {
      if (ev && ev.type === 'hashchange') for (const fn of winListeners.hashchange || []) fn(ev);
      return true;
    },
  };
  const document = {
    title: '',
    body,
    get activeElement() { return activeElement; },
    set activeElement(v: UiEl | null) { activeElement = v; },
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s === '[data-nav="back"]' ? back
      : s === '[data-nav="forward"]' ? fwd
        : s === '[data-rmode="doc"]' ? rmodeButtons.doc
          : s === '[data-rmode="raw"]' ? rmodeButtons.raw
            : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? els.get(`#${id}`) ?? headings.get(id) ?? null,
    addEventListener: (type: string, fn: (e: any) => void) => {
      (docListeners[type] ||= []).push(fn);
      if (type === 'click') clickListeners.push(fn);
    },
  };
  const heading = (id: string) => headings.get(id) ?? null;
  el('#thmm').hidden = true;
  return { document, el, heading, back, fwd, rmodeButtons, clickListeners, docListeners, location, history, historyEntries, windowEvents };
}

function loadReader(docs: Record<string, object> = {}, requestImpl?: (name: string, input: JsonObject) => unknown, extraContext: Record<string, unknown> = {}) {
  const { document, el, heading, back, fwd, rmodeButtons, clickListeners, docListeners, location, history, historyEntries, windowEvents } = makeDom();
  const pluginListeners = new Map<string, PluginListener>();
  let storageListener: ((e: { key: string }) => void) | null = null;
  const storageData = new Map<string, unknown>();
  const orca = {
    document: { get: async () => ({}) },
    plugin: {
      request: async (name: string, input: JsonObject) => {
        if (requestImpl) {
          const out = requestImpl(name, input);
          if (out !== undefined) return out;
        }
        if (name === 'files') return { files: Object.values(docs) };
        if (name === 'currentFile') return { path: '' };
        if (name === 'file') {
          const p = input.path;
          const d = typeof p === 'string' ? docs[p] : undefined;
          if (!d) throw Object.assign(new Error('missing'), { code: 'invalid_params' });
          return d;
        }
        return {};
      },
      on: (ev: string, fn: PluginListener) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => storageData.get(k) ?? null,
      set: async (k: string, v: unknown) => { storageData.set(k, v); if (storageListener) storageListener({ key: k }); },
      onDidChange: (fn: (e: { key: string }) => void) => { storageListener = fn; },
    },
  };
  const window = { ...windowEvents, orca, location, history, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout, ...extraContext });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'learn-reader.js', 'reader.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const fireClick = (dataset: Record<string, string>) => {
    for (const fn of clickListeners) fn({ target: { closest: () => ({ dataset, matches: () => false }) }, preventDefault() {} });
  };
  const fireClickAt = (closestResult: unknown) => {
    for (const fn of clickListeners) fn({ target: { closest: () => closestResult }, preventDefault() {} });
  };
  const fireKeyDown = (key: string) => {
    for (const fn of docListeners.keydown || []) fn({ key });
  };
  return { B: (window as any).Bank, document, el, heading, back, fwd, rmodeButtons, clickListeners, fireClick, fireClickAt, fireKeyDown, pluginListeners, storageData, location, history, historyEntries, window, triggerStorage: (key: string) => storageListener?.({ key }) };
}

const DOCS: Record<string, object> = {
  'groups/alpha/guide.md': { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide\nHello', truncated: false, raw: '---\nsummary: Guide\n---\n# Guide\nHello\n', rawTruncated: false },
  'knowledge/global/note.md': { path: 'knowledge/global/note.md', kind: 'knowledge', group: '', repo: 'global', name: 'note', date: '2026-01-02', format: 'md', title: 'Note', summary: 'Sum', body: 'Body', truncated: false, raw: '---\nsummary: Sum\n---\n# Note\n\nBody', rawTruncated: false },
  'groups/alpha/group.json': { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-03', format: 'json', body: '{"repos":["a"],"bots":["b"]}', truncated: false, raw: '{"repos":["a"],"bots":["b"]}', rawTruncated: false },
  'me.md': { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-04', format: 'md', title: 'Me', summary: '', invalidAt: '', body: 'Private preference body', truncated: false, raw: '---\nsummary: Me\n---\n# Me\n\nPrivate preference body', rawTruncated: false },
};

const TOC_DOC = {
  path: 'knowledge/global/toc.md',
  kind: 'knowledge',
  group: '',
  repo: 'global',
  name: 'toc',
  date: '2026-01-06',
  format: 'md',
  title: 'TOC Doc',
  summary: '',
  body: '## First\ntext\n### Sub\ntext\n## Second\ntext',
  truncated: false,
  raw: '## First\n',
  rawTruncated: false,
};

test('reader opens files, navigates back/forward, and handles bank.open events', async () => {
  const { B, back, fwd, el, pluginListeners } = loadReader(DOCS);
  await B.ready;
  assert.deepEqual(structuredClone(B.historyState()), { history: [], index: -1, canBack: false, canForward: false });
  assert.equal(back.disabled, true);
  assert.equal(fwd.disabled, true);

  await B.openFile('groups/alpha/guide.md');
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.ok(el('#rmain').innerHTML.includes('Hello'));
  assert.equal(back.disabled, true);

  pluginListeners.get('bank.open')!({ path: 'knowledge/global/note.md' });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(structuredClone(B.historyState()), {
    history: ['groups/alpha/guide.md', 'knowledge/global/note.md'],
    index: 1,
    canBack: true,
    canForward: false,
  });
  assert.equal(back.disabled, false);
  assert.equal(fwd.disabled, true);

  await B.goBack();
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.equal(back.disabled, true);
  assert.equal(fwd.disabled, false);

  await B.goForward();
  assert.equal(el('#rlabel').textContent, 'Bank / Dùng chung / note.md');
  assert.equal(back.disabled, false);
  assert.equal(fwd.disabled, true);

  await B.openFile('groups/alpha/group.json');
  assert.ok(el('#rmain').innerHTML.includes('<h2>Repo</h2>'));
  assert.ok(el('#rmain').innerHTML.includes('<li>a</li>'));
});

test('reader renders me.md as Hồ sơ with the path line and body', async () => {
  const { B, document, el } = loadReader(DOCS);
  await B.ready;
  await B.openFile('me.md');
  assert.equal(el('#rlabel').textContent, 'Bank / Hồ sơ / me.md');
  assert.equal(document.title, 'Hồ sơ | Bank');
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('<h1>Hồ sơ</h1>'));
  assert.ok(html.includes('me.md, sửa 04/01'));
  assert.ok(html.includes('Private preference body'));
});

test('reader toggle #rmode shows only on bank files, defaults to Đọc, renders raw lines from 1, and hides on Học', async () => {
  const { B, el, rmodeButtons, fireClick } = loadReader(DOCS, (name, input) => {
    if (name === 'learnDay') return { day: String(input.day), state: 'empty', count: 0, waiting: 0, failed: 0, recommendedCount: 0, lines: [], unapproved: [] };
    return undefined;
  });
  await B.ready;
  assert.equal(el('#rmode').hidden, true);

  await B.openFile('knowledge/global/note.md');
  assert.equal(el('#rmode').hidden, false);
  assert.equal(rmodeButtons.doc['aria-pressed'], 'true');
  assert.equal(rmodeButtons.raw['aria-pressed'], 'false');
  const docHtml = el('#rmain').innerHTML;
  assert.ok(docHtml.includes('<div class="md">'));
  assert.ok(docHtml.includes('<h1>'));
  assert.equal(docHtml.includes('class="rn"'), false);

  fireClick({ rmode: 'raw' });
  const rawHtml = el('#rmain').innerHTML;
  assert.ok(rawHtml.includes('<div class="dp raw">'));
  assert.ok(rawHtml.includes('<span class="rn" aria-hidden="true">1</span><span class="rt">---\n</span>'));
  assert.ok(rawHtml.includes('<span class="rn" aria-hidden="true">2</span><span class="rt">summary: Sum\n</span>'));
  assert.ok(rawHtml.includes('<span class="rt"># Note\n</span>'));
  assert.equal(rawHtml.includes('class="trail"'), false);
  assert.equal(rawHtml.includes('<div class="md">'), false);
  assert.equal(rmodeButtons.raw['aria-pressed'], 'true');
  assert.equal(rmodeButtons.doc['aria-pressed'], 'false');

  fireClick({ rmode: 'doc' });
  assert.equal(el('#rmain').innerHTML, docHtml);
  assert.equal(rmodeButtons.doc['aria-pressed'], 'true');

  await B.openLearn('day', '2026-12-25');
  assert.equal(el('#rmode').hidden, true);
});

test('raw view keeps line endings, trailing newline, CRLF, and row counts', async () => {
  const docs: Record<string, object> = {
    ...DOCS,
    'knowledge/global/multi.md': { path: 'knowledge/global/multi.md', kind: 'knowledge', group: '', repo: 'global', name: 'multi', date: '2026-01-02', format: 'md', title: 'Multi', summary: 'Multi', body: 'one\ntwo', truncated: false, raw: 'one\ntwo\n', rawTruncated: false },
    'knowledge/global/gaps.md': { path: 'knowledge/global/gaps.md', kind: 'knowledge', group: '', repo: 'global', name: 'gaps', date: '2026-01-02', format: 'md', title: 'Gaps', summary: 'Gaps', body: 'a\n', truncated: false, raw: 'a\n\n', rawTruncated: false },
    'knowledge/global/crlf.md': { path: 'knowledge/global/crlf.md', kind: 'knowledge', group: '', repo: 'global', name: 'crlf', date: '2026-01-02', format: 'md', title: 'Crlf', summary: 'Crlf', body: 'one\ntwo', truncated: false, raw: 'one\r\ntwo\r\n', rawTruncated: false },
    'knowledge/global/empty.md': { path: 'knowledge/global/empty.md', kind: 'knowledge', group: '', repo: 'global', name: 'empty', date: '2026-01-02', format: 'md', title: 'Empty', summary: 'Empty', body: '', truncated: false, raw: '', rawTruncated: false },
    'knowledge/global/long.md': { path: 'knowledge/global/long.md', kind: 'knowledge', group: '', repo: 'global', name: 'long', date: '2026-01-03', format: 'md', title: 'Long', summary: 'Long', body: 'a\nb', truncated: false, raw: 'a\nb', rawTruncated: true },
  };
  const { B, el, fireClick } = loadReader(docs);
  await B.ready;
  const rows = () => (el('#rmain').innerHTML.match(/class="rn"/g) || []).length;

  await B.openFile('knowledge/global/multi.md');
  fireClick({ rmode: 'raw' });
  assert.equal(rows(), 2);
  assert.ok(el('#rmain').innerHTML.includes('<span class="rn" aria-hidden="true">1</span><span class="rt">one\n</span>'));
  assert.ok(el('#rmain').innerHTML.includes('<span class="rn" aria-hidden="true">2</span><span class="rt">two\n</span>'));
  assert.ok(el('#rmain').innerHTML.includes('<span class="trail">\n</span>'));
  assert.equal(el('#rmain').innerHTML.includes('>3<'), false);

  await B.openFile('knowledge/global/gaps.md');
  assert.equal(rows(), 2);
  assert.ok(el('#rmain').innerHTML.includes('<span class="rn" aria-hidden="true">2</span><span class="rt">\n</span>'));
  assert.ok(el('#rmain').innerHTML.includes('<span class="trail">\n</span>'));

  await B.openFile('knowledge/global/crlf.md');
  assert.equal(rows(), 2);
  assert.ok(el('#rmain').innerHTML.includes('<span class="rn" aria-hidden="true">1</span><span class="rt">one&#13;\n</span>'));
  assert.ok(el('#rmain').innerHTML.includes('<span class="rn" aria-hidden="true">2</span><span class="rt">two&#13;\n</span>'));
  assert.ok(el('#rmain').innerHTML.includes('<span class="trail">&#13;\n</span>'));

  await B.openFile('knowledge/global/empty.md');
  assert.ok(el('#rmain').innerHTML.includes('<div class="dp raw">'));
  assert.equal(rows(), 0);
  assert.equal(el('#rmain').innerHTML.includes('class="trail"'), false);

  await B.openFile('knowledge/global/long.md');
  assert.equal(rows(), 2);
  assert.ok(el('#rmain').innerHTML.includes('<span class="rt">b</span>'));
  assert.equal(el('#rmain').innerHTML.includes('class="trail"'), false);
  assert.ok(el('#rmain').innerHTML.includes('File dài, đã cắt bớt.'));
  const css = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  assert.match(css, /\.rn\{[^}]*user-select:none/);
  assert.match(css, /\.trail\{[^}]*position:absolute/);
});

test('theme.js exposes 10 themes with indigo default and syncs on storage.onDidChange', async () => {
  const { B, document, storageData, triggerStorage } = loadReader(DOCS);
  await B.ready;
  assert.equal(B.THEMES.length, 10);
  assert.equal(document.documentElement.dataset.theme, 'indigo');

  B.setTheme('forest');
  assert.equal(document.documentElement.dataset.theme, 'forest');
  assert.equal(storageData.get('theme'), 'forest');

  storageData.set('theme', 'paper');
  triggerStorage('theme');
  await new Promise(r => setImmediate(r));
  assert.equal(document.documentElement.dataset.theme, 'paper');
});

test('reader renders cases.jsonl as lesson cards with status, count, date, lesson and quote while keeping inbox.jsonl plain', async () => {
  const docs: Record<string, object> = {
    'groups/alpha/cases.jsonl': {
      path: 'groups/alpha/cases.jsonl',
      kind: 'gfile',
      group: 'alpha',
      repo: '',
      name: 'cases',
      date: '2026-01-05',
      format: 'jsonl',
      body: [
        JSON.stringify({ at: '2026-01-02', status: 'active', count: 3, lesson: 'Run npm test first', text: 'remember to run tests' }),
        JSON.stringify({ at: '2026-01-03', status: 'dropped', count: 1, lesson: 'Old rule', text: 'Old rule' }),
      ].join('\n'),
      truncated: false,
      raw: '',
      rawTruncated: false,
    },
    'groups/alpha/inbox.jsonl': {
      path: 'groups/alpha/inbox.jsonl',
      kind: 'gfile',
      group: 'alpha',
      repo: '',
      name: 'inbox',
      date: '2026-01-05',
      format: 'jsonl',
      body: JSON.stringify({ at: '2026-01-04', text: 'raw inbox note' }),
      truncated: false,
      raw: '',
      rawTruncated: false,
    },
  };
  const { B, el } = loadReader(docs);
  await B.ready;

  await B.openFile('groups/alpha/cases.jsonl');
  const casesHtml = el('#rmain').innerHTML;
  assert.ok(casesHtml.includes('class="case-card"'));
  assert.ok(casesHtml.includes('Đang dùng'));
  assert.ok(casesHtml.includes('Đã bỏ'));
  assert.ok(casesHtml.includes('×3'));
  assert.equal(casesHtml.includes('×1'), false);
  assert.ok(casesHtml.includes('Run npm test first'));
  assert.ok(casesHtml.includes('“remember to run tests”'));
  assert.equal(casesHtml.includes('“Old rule”'), false);

  await B.openFile('groups/alpha/inbox.jsonl');
  const inboxHtml = el('#rmain').innerHTML;
  assert.equal(inboxHtml.includes('class="case-card"'), false);
  assert.ok(inboxHtml.includes('raw inbox note'));
});

test('reader renders canonical cases rows as rule and date without owner quotes', async () => {
  const docs: Record<string, object> = {
    'groups/alpha/cases.jsonl': {
      path: 'groups/alpha/cases.jsonl',
      kind: 'gfile',
      group: 'alpha',
      repo: '',
      name: 'cases',
      date: '2026-01-05',
      format: 'jsonl',
      body: JSON.stringify({ rule: 'Check setting before asking.', date: '2026-01-06T00:00:00.000Z' }),
      truncated: false,
      raw: '',
      rawTruncated: false,
    },
  };
  const { B, el } = loadReader(docs);
  await B.ready;
  await B.openFile('groups/alpha/cases.jsonl');
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('class="case-card"'));
  assert.ok(html.includes('Check setting before asking.'));
  assert.equal(html.includes('Đã bỏ'), false);
  assert.equal(html.includes('Đang dùng'), false);
  assert.equal(html.includes('case-quote'), false);
});

test('reader renders TOC in the header for markdown with 3+ H2/H3 in doc mode and hides it otherwise', async () => {
  const docs: Record<string, object> = {
    ...DOCS,
    [TOC_DOC.path]: TOC_DOC,
    'knowledge/global/short.md': {
      path: 'knowledge/global/short.md',
      kind: 'knowledge',
      group: '',
      repo: 'global',
      name: 'short',
      date: '2026-01-06',
      format: 'md',
      title: 'Short',
      summary: '',
      body: '## Only\ntext\n### One sub\ntext',
      truncated: false,
      raw: '## Only\n',
      rawTruncated: false,
    },
  };
  const { B, el, fireClick } = loadReader(docs, (name, input) => {
    if (name === 'learnDay') return { day: String(input.day), state: 'empty', count: 0, waiting: 0, failed: 0, recommendedCount: 0, lines: [], unapproved: [] };
    return undefined;
  });
  await B.ready;
  assert.equal(el('#tocwrap').hidden, true);

  await B.openFile(TOC_DOC.path);
  assert.equal(el('#tocwrap').hidden, false);
  assert.equal(el('#tocpoph').textContent, 'Mục lục (3)');
  assert.equal(el('#tocbtncur').textContent, '· First');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'false');
  const list = el('#toclist').innerHTML;
  assert.ok(list.includes('href="#first"'));
  assert.ok(list.includes('href="#sub"'));
  assert.ok(list.includes('href="#second"'));
  assert.ok(list.includes('toc-l3'));
  assert.ok(list.includes('data-toc="first"'));
  assert.ok(list.includes('class="toc-l2 active" href="#first" data-toc="first" aria-current="true"'));
  const html = el('#rmain').innerHTML;
  assert.equal(html.includes('<details class="toc"'), false);
  assert.ok(html.includes('id="first"'));
  assert.ok(html.includes('id="second"'));

  fireClick({ rmode: 'raw' });
  const rawHtml = el('#rmain').innerHTML;
  assert.equal(rawHtml.includes('Chép path'), false);
  assert.equal(rawHtml.includes('Chép gốc'), false);
  assert.equal(el('#tocwrap').hidden, true);
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#rmain').innerHTML.includes('class="toc'), false);

  fireClick({ rmode: 'doc' });
  assert.equal(el('#tocwrap').hidden, false);

  await B.openFile('knowledge/global/short.md');
  assert.equal(el('#tocwrap').hidden, true);
  await B.openFile('groups/alpha/guide.md');
  assert.equal(el('#tocwrap').hidden, true);
  await B.openFile('groups/alpha/group.json');
  assert.equal(el('#tocwrap').hidden, true);
  await B.openLearn('day', '2026-12-25');
  assert.equal(el('#tocwrap').hidden, true);
});

test('reader TOC trigger is a disclosure button with no menu claim', () => {
  const page = readFileSync(new URL('./ui/reader.html', import.meta.url), 'utf8');
  const trigger = page.match(/<button id="tocbtn"[^>]*>/)?.[0] ?? '';
  assert.ok(trigger.includes('data-toc-toggle="1"'));
  assert.ok(trigger.includes('aria-expanded="false"'));
  assert.equal(trigger.includes('aria-haspopup'), false);
});

test('reader TOC dropdown toggles, closes on outside click, Escape and link click, and scrolls to the heading', async () => {
  const { B, el, heading, fireClick, fireClickAt, fireKeyDown } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);

  fireClick({ tocToggle: '1' });
  assert.equal(el('#tocpop').hidden, false);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'true');

  fireClickAt(null);
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'false');

  fireClick({ tocToggle: '1' });
  fireKeyDown('Escape');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'false');

  const calls: unknown[] = [];
  heading('sub')!.scrollIntoView = (opts: unknown) => { calls.push(opts); };
  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'sub' });
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'false');
  assert.equal(calls.length, 1);
  assert.deepEqual(structuredClone(calls[0]), { behavior: 'smooth', block: 'start' });
  assert.equal(el('#tocbtncur').textContent, '· Sub');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l3 active" href="#sub" data-toc="sub" aria-current="true"'));
});

test('reader scroll updates the active TOC heading and link without touching #rmain content', async () => {
  const { B, el, heading } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  heading('first')!.offsetTop = 10;
  heading('sub')!.offsetTop = 120;
  heading('second')!.offsetTop = 240;
  const before = main.innerHTML;
  main.scrollTop = 0;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');
  assert.equal(main.innerHTML, before);

  main.scrollTop = 100;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Sub');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l3 active" href="#sub"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#first" data-toc="first" aria-current'), false);
  assert.equal(main.innerHTML, before);

  main.scrollTop = 200;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#second"'));
  assert.equal(main.innerHTML, before);
});

test('reader TOC click updates the URL fragment including duplicate-suffixed ids', async () => {
  const dup = { ...TOC_DOC, path: 'knowledge/global/dup.md', name: 'dup', body: '## X\na\n## X-2\nb\n## X\nc' };
  const { B, el, location, fireClick } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC, [dup.path]: dup });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'second' });
  assert.equal(location.hash, '#second');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtn').getAttribute('aria-expanded'), 'false');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#second" data-toc="second" aria-current="true"'));

  await B.openFile(dup.path);
  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'x-3' });
  assert.equal(location.hash, '#x-3');
  assert.equal(el('#tocbtncur').textContent, '· X');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-3" data-toc="x-3" aria-current="true"'));
});

test('reader TOC selections push history entries, emit hashchange, and restore active heading on back/forward', async () => {
  const dup = { ...TOC_DOC, path: 'knowledge/global/dup.md', name: 'dup', body: '## X\na\n## X-2\nb\n## X\nc' };
  const { B, el, heading, location, history, historyEntries, window, fireClick } = loadReader({ ...DOCS, [dup.path]: dup });
  await B.ready;
  await B.openFile(dup.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('x')!.offsetTop = 10;
  heading('x-2')!.offsetTop = 120;
  heading('x-3')!.offsetTop = 240;
  const scrolls: string[] = [];
  for (const id of ['x', 'x-2', 'x-3']) {
    const node = heading(id)!;
    const base = node.scrollIntoView;
    node.scrollIntoView = (opts?: unknown) => { scrolls.push(id); base(opts); };
  }
  const events: string[] = [];
  window.addEventListener('hashchange', () => { events.push(location.hash); });
  assert.deepEqual([...historyEntries], ['']);
  assert.equal(history.length, 1);

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'x' });
  assert.deepEqual([...historyEntries], ['', '#x']);
  assert.equal(history.length, 2);
  assert.deepEqual(events, ['#x']);
  assert.equal(location.hash, '#x');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtncur').textContent, '· X');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x" data-toc="x" aria-current="true"'));
  assert.deepEqual(scrolls, ['x']);

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'x-2' });
  assert.deepEqual([...historyEntries], ['', '#x', '#x-2']);
  assert.deepEqual(events, ['#x', '#x-2']);
  assert.equal(location.hash, '#x-2');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(el('#tocbtncur').textContent, '· X-2');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-2" data-toc="x-2" aria-current="true"'));

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'x-3' });
  assert.deepEqual([...historyEntries], ['', '#x', '#x-2', '#x-3']);
  assert.deepEqual(events, ['#x', '#x-2', '#x-3']);
  assert.equal(location.hash, '#x-3');
  assert.equal(el('#tocbtncur').textContent, '· X');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-3" data-toc="x-3" aria-current="true"'));

  history.back();
  assert.equal(location.hash, '#x-2');
  assert.equal(el('#tocbtncur').textContent, '· X-2');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-2" data-toc="x-2" aria-current="true"'));
  assert.equal(scrolls[scrolls.length - 1], 'x-2');

  history.forward();
  assert.equal(location.hash, '#x-3');
  assert.equal(el('#tocbtncur').textContent, '· X');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-3" data-toc="x-3" aria-current="true"'));
});

test('reader TOC selection emits hashchange with the document URLs before and after the selected fragment', async () => {
  const { B, location, historyEntries, window, fireClick } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const events: Array<{ oldURL: string; newURL: string }> = [];
  window.addEventListener('hashchange', (e: any) => { events.push({ oldURL: e.oldURL, newURL: e.newURL }); });

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'second' });
  assert.deepEqual(events, [{ oldURL: DOC_URL, newURL: `${DOC_URL}#second` }]);
  assert.deepEqual([...historyEntries], ['', '#second']);
  assert.equal(location.hash, '#second');
  assert.equal(location.href, `${DOC_URL}#second`);

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'sub' });
  assert.deepEqual(events[1], { oldURL: `${DOC_URL}#second`, newURL: `${DOC_URL}#sub` });
  assert.equal(location.hash, '#sub');
  assert.equal(location.href, `${DOC_URL}#sub`);
});

test('reader TOC restores a Vietnamese heading from a percent-encoded fragment on history back without duplicate entries', async () => {
  const doc = { ...TOC_DOC, path: 'knowledge/global/vi.md', name: 'vi', body: '## Bắt đầu\na\n## Cách chạy\nb\n## Kết thúc\nc' };
  const { B, el, heading, location, history, historyEntries, fireClick } = loadReader({ ...DOCS, [doc.path]: doc });
  await B.ready;
  await B.openFile(doc.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('bắt-đầu')!.offsetTop = 10;
  heading('cách-chạy')!.offsetTop = 120;
  heading('kết-thúc')!.offsetTop = 240;
  assert.ok(el('#toclist').innerHTML.includes('href="#cách-chạy" data-toc="cách-chạy"'));

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'cách-chạy' });
  assert.equal(location.hash, '#c%C3%A1ch-ch%E1%BA%A1y');
  assert.deepEqual([...historyEntries], ['', '#c%C3%A1ch-ch%E1%BA%A1y']);
  assert.equal(el('#tocbtncur').textContent, '· Cách chạy');

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'kết-thúc' });
  assert.deepEqual([...historyEntries], ['', '#c%C3%A1ch-ch%E1%BA%A1y', '#k%E1%BA%BFt-th%C3%BAc']);
  assert.equal(el('#tocbtncur').textContent, '· Kết thúc');

  history.back();
  assert.equal(location.hash, '#c%C3%A1ch-ch%E1%BA%A1y');
  assert.equal(el('#tocbtncur').textContent, '· Cách chạy');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#cách-chạy" data-toc="cách-chạy" aria-current="true"'));
  assert.equal(main.scrollTop, 120);

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'cách-chạy' });
  assert.deepEqual([...historyEntries], ['', '#c%C3%A1ch-ch%E1%BA%A1y', '#k%E1%BA%BFt-th%C3%BAc']);

  history.forward();
  assert.equal(location.hash, '#k%E1%BA%BFt-th%C3%BAc');
  assert.equal(el('#tocbtncur').textContent, '· Kết thúc');
});

test('reader TOC keeps the short last section active at the bottom after jumping to it', async () => {
  const { B, el, heading, fireClick } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('first')!.offsetTop = 10;
  heading('sub')!.offsetTop = 120;
  heading('second')!.offsetTop = 700;
  main.scrollTop = 0;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'second' });
  assert.equal(main.scrollTop, 600);
  assert.equal(el('#tocbtncur').textContent, '· Second');
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#second" data-toc="second" aria-current="true"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#sub" data-toc="sub" aria-current'), false);
});

test('reader TOC keeps a clamped middle jump active at the scroll limit while the short last section stays active at the bottom', async () => {
  const doc = { ...TOC_DOC, path: 'knowledge/global/middle.md', name: 'middle', body: '## First\na\n## Middle\nb\n## Last\nc' };
  const { B, el, heading, fireClick } = loadReader({ ...DOCS, [doc.path]: doc });
  await B.ready;
  await B.openFile(doc.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('first')!.offsetTop = 10;
  heading('middle')!.offsetTop = 700;
  heading('last')!.offsetTop = 760;
  main.scrollTop = 600;
  main.fireEvent('scroll');
  assert.equal(main.scrollTop, 600);
  assert.equal(el('#tocbtncur').textContent, '· Last');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#last" data-toc="last" aria-current="true"'));

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'middle' });
  assert.equal(main.scrollTop, 600);
  assert.equal(el('#tocbtncur').textContent, '· Middle');
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Middle');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#middle" data-toc="middle" aria-current="true"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#last" data-toc="last" aria-current'), false);

  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'last' });
  assert.equal(main.scrollTop, 600);
  assert.equal(el('#tocbtncur').textContent, '· Last');
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Last');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#last" data-toc="last" aria-current="true"'));
});

test('reader TOC drops a retained clamped middle heading after the reader scrolls away and back to the bottom', async () => {
  const doc = { ...TOC_DOC, path: 'knowledge/global/middle.md', name: 'middle', body: '## First\na\n## Middle\nb\n## Last\nc' };
  const { B, el, heading, fireClick } = loadReader({ ...DOCS, [doc.path]: doc });
  await B.ready;
  await B.openFile(doc.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('first')!.offsetTop = 10;
  heading('middle')!.offsetTop = 700;
  heading('last')!.offsetTop = 760;
  main.scrollTop = 0;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');

  heading('middle')!.scrollIntoView = () => {};
  fireClick({ tocToggle: '1' });
  fireClick({ toc: 'middle' });
  for (const y of [120, 300, 480, 600]) {
    main.scrollTop = y;
    main.fireEvent('scroll');
  }
  assert.equal(main.scrollTop, 600);
  assert.equal(el('#tocbtncur').textContent, '· Middle');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#middle" data-toc="middle" aria-current="true"'));

  main.scrollTop = 0;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');

  main.scrollTop = 600;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Last');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#last" data-toc="last" aria-current="true"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#middle" data-toc="middle" aria-current'), false);
});

test('reader TOC keeps focus on the focused link while open and returns focus to the trigger', async () => {
  const { B, el, heading, document, fireClick, fireClickAt, fireKeyDown } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  heading('first')!.offsetTop = 10;
  heading('sub')!.offsetTop = 120;
  heading('second')!.offsetTop = 240;
  const linkFor = (id: string) => el('#toclist').querySelectorAll('a[data-toc]').find(a => a.dataset.toc === id)!;

  fireClick({ tocToggle: '1' });
  const subLink = linkFor('sub');
  subLink.focus();
  assert.equal(document.activeElement, subLink);
  main.scrollTop = 200;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.equal(document.activeElement?.dataset.toc, 'sub');

  linkFor('second').focus();
  fireClick({ toc: 'second' });
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, el('#tocbtn'));

  fireClick({ tocToggle: '1' });
  main.focus();
  fireKeyDown('Escape');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, el('#tocbtn'));

  fireClick({ tocToggle: '1' });
  main.focus();
  fireClickAt(null);
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, main);
});

test('reader TOC returns focus to the trigger through the smooth jump and keeps it through post-jump scroll updates', async () => {
  const { B, el, heading, document, fireClick, fireClickAt, fireKeyDown } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  main.clientHeight = 400;
  main.scrollHeight = 1000;
  heading('first')!.offsetTop = 10;
  heading('sub')!.offsetTop = 120;
  heading('second')!.offsetTop = 240;
  const linkFor = (id: string) => el('#toclist').querySelectorAll('a[data-toc]').find(a => a.dataset.toc === id)!;

  heading('second')!.scrollIntoView = () => {};
  fireClick({ tocToggle: '1' });
  linkFor('second').focus();
  assert.equal(document.activeElement, linkFor('second'));
  fireClick({ toc: 'second' });
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, el('#tocbtn'));

  for (const y of [60, 120, 180, 240]) {
    main.scrollTop = y;
    main.fireEvent('scroll');
    assert.equal(document.activeElement, el('#tocbtn'));
  }
  assert.equal(el('#tocbtncur').textContent, '· Second');

  fireClick({ tocToggle: '1' });
  main.focus();
  fireKeyDown('Escape');
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, el('#tocbtn'));
  main.scrollTop = 120;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Sub');
  assert.equal(document.activeElement, el('#tocbtn'));

  fireClick({ tocToggle: '1' });
  main.focus();
  fireClickAt(null);
  assert.equal(el('#tocpop').hidden, true);
  assert.equal(document.activeElement, main);
  main.scrollTop = 240;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.equal(document.activeElement, main);
});

test('reader TOC targets headings inside #rmain when a slug collides with the header button or main ids', async () => {
  const doc = { ...TOC_DOC, path: 'knowledge/global/collide.md', name: 'collide', body: '## First\na\n## Tocbtn\nb\n## Rmain\nc\n## Last\nd' };
  const { B, el, heading, fireClick } = loadReader({ ...DOCS, [doc.path]: doc });
  await B.ready;
  await B.openFile(doc.path);
  const main = el('#rmain');
  heading('first')!.offsetTop = 10;
  heading('tocbtn')!.offsetTop = 120;
  heading('rmain')!.offsetTop = 240;
  heading('last')!.offsetTop = 360;
  main.scrollTop = 0;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#first" data-toc="first" aria-current="true"'));

  const calls: unknown[] = [];
  el('#tocbtn').scrollIntoView = () => { calls.push('header-button'); };
  main.scrollIntoView = () => { calls.push('main'); };
  heading('tocbtn')!.scrollIntoView = (opts: unknown) => { calls.push(opts); };
  heading('rmain')!.scrollIntoView = (opts: unknown) => { calls.push(opts); };
  fireClick({ toc: 'tocbtn' });
  assert.equal(el('#tocbtncur').textContent, '· Tocbtn');
  fireClick({ toc: 'rmain' });
  assert.equal(el('#tocbtncur').textContent, '· Rmain');
  assert.deepEqual(structuredClone(calls), [{ behavior: 'smooth', block: 'start' }, { behavior: 'smooth', block: 'start' }]);
});

test('reader re-render keeps the active TOC section from the current scroll position', async () => {
  const { B, el, heading } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  heading('first')!.offsetTop = 10;
  heading('sub')!.offsetTop = 120;
  heading('second')!.offsetTop = 240;
  main.scrollTop = 200;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  B.render();
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#second" data-toc="second" aria-current="true"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#first" data-toc="first" aria-current'), false);
});

test('reader TOC gives distinct targets when a literal -2 heading collides with a duplicate heading id', async () => {
  const doc = { ...TOC_DOC, path: 'knowledge/global/dup.md', name: 'dup', body: '## X\na\n## X-2\nb\n## X\nc' };
  const { B, el, heading } = loadReader({ ...DOCS, [doc.path]: doc });
  await B.ready;
  await B.openFile(doc.path);
  const list = el('#toclist').innerHTML;
  assert.ok(list.includes('href="#x"'));
  assert.ok(list.includes('href="#x-2"'));
  assert.ok(list.includes('href="#x-3"'));
  const main = el('#rmain');
  assert.ok(main.innerHTML.includes('<h2 id="x">X</h2>'));
  assert.ok(main.innerHTML.includes('<h2 id="x-2">X-2</h2>'));
  assert.ok(main.innerHTML.includes('<h2 id="x-3">X</h2>'));
  heading('x')!.offsetTop = 10;
  heading('x-2')!.offsetTop = 120;
  heading('x-3')!.offsetTop = 240;
  main.scrollTop = 200;
  main.fireEvent('scroll');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#x-3" data-toc="x-3" aria-current="true"'));
  assert.equal(el('#tocbtncur').textContent, '· X');
});

interface CssRule { selectors: string[]; decls: Record<string, string>; order: number }
interface CssEl { tag?: string; id?: string; classes?: string[]; attrs?: string[] }

function parseCssRules(sources: string[]): CssRule[] {
  const rules: CssRule[] = [];
  let order = 0;
  for (const css of sources) {
    for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = m[1].trim().split(',').map(s => s.trim()).filter(Boolean);
      const decls: Record<string, string> = {};
      for (const d of m[2].split(';')) {
        const i = d.indexOf(':');
        if (i < 0) continue;
        decls[d.slice(0, i).trim()] = d.slice(i + 1).trim();
      }
      rules.push({ selectors, decls, order: order++ });
    }
  }
  return rules;
}

function compoundMatches(compound: string, el: CssEl): boolean {
  let rest = compound;
  const nots: string[] = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner: string) => { nots.push(inner); return ''; });
  for (const inner of nots) if (compoundMatches(inner.trim(), el)) return false;
  for (const m of rest.matchAll(/\[([\w-]+)\]/g)) if (!(el.attrs || []).includes(m[1])) return false;
  rest = rest.replace(/\[[^\]]+\]/g, '');
  for (const m of rest.matchAll(/#([\w-]+)/g)) if (el.id !== m[1]) return false;
  rest = rest.replace(/#[\w-]+/g, '');
  for (const m of rest.matchAll(/\.([\w-]+)/g)) if (!(el.classes || []).includes(m[1])) return false;
  rest = rest.replace(/\.[\w-]+/g, '');
  const tag = rest.trim();
  return !tag || tag === '*' || tag === (el.tag || 'div');
}

function selectorMatches(selector: string, chain: CssEl[]): boolean {
  const parts = selector.trim().split(/\s+/);
  if (!compoundMatches(parts[parts.length - 1], chain[chain.length - 1])) return false;
  let ci = chain.length - 2;
  for (let pi = parts.length - 2; pi >= 0; pi--) {
    let found = false;
    while (ci >= 0) {
      if (compoundMatches(parts[pi], chain[ci])) { found = true; ci--; break; }
      ci--;
    }
    if (!found) return false;
  }
  return true;
}

function specificityOf(selector: string): [number, number, number] {
  const s = selector.replace(/:not\(([^)]+)\)/g, ' $1 ');
  const ids = (s.match(/#[\w-]+/g) || []).length;
  const classes = (s.match(/\.[\w-]+|\[[^\]]+\]|:[a-z-]+/g) || []).length;
  const types = s.replace(/#[\w-]+/g, ' ').replace(/\.[\w-]+/g, ' ').replace(/\[[^\]]+\]/g, ' ').replace(/:[a-z-]+/g, ' ')
    .split(/\s+/).filter(t => t && t !== '*' && /^[a-z]/i.test(t)).length;
  return [ids, classes, types];
}

function cascadedProp(chain: CssEl[], rules: CssRule[], prop: string): string | undefined {
  let best: { spec: [number, number, number]; order: number; value: string } | null = null;
  for (const rule of rules) {
    if (!Object.hasOwn(rule.decls, prop)) continue;
    for (const sel of rule.selectors) {
      if (!selectorMatches(sel, chain)) continue;
      const spec = specificityOf(sel);
      const wins = !best
        || spec[0] > best.spec[0]
        || (spec[0] === best.spec[0] && (spec[1] > best.spec[1]
          || (spec[1] === best.spec[1] && (spec[2] > best.spec[2]
            || (spec[2] === best.spec[2] && rule.order > best.order)))));
      if (wins) best = { spec, order: rule.order, value: rule.decls[prop] };
    }
  }
  return best?.value;
}

test('reader.css cascade inside #rmain yields 860px doc margins, uncapped .md/.sum, 960px raw, and heading scroll offset', () => {
  const rules = parseCssRules([
    readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8'),
    readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8'),
  ]);
  const rmain: CssEl = { tag: 'main', id: 'rmain' };
  const docWrap: CssEl[] = [rmain, { tag: 'div', classes: ['dp'] }];
  const docMd: CssEl[] = [...docWrap, { tag: 'div', classes: ['md'] }];
  const docSum: CssEl[] = [...docWrap, { tag: 'p', classes: ['sum'] }];
  const rawWrap: CssEl[] = [rmain, { tag: 'div', classes: ['dp', 'raw'] }];
  assert.equal(cascadedProp(docWrap, rules, 'max-width'), '860px');
  assert.equal(cascadedProp(docWrap, rules, 'margin'), '0 auto');
  assert.equal(cascadedProp(docMd, rules, 'max-width'), 'none');
  assert.equal(cascadedProp(docSum, rules, 'max-width'), 'none');
  assert.equal(cascadedProp(rawWrap, rules, 'max-width'), '960px');
  assert.equal(cascadedProp([...docMd, { tag: 'h2', attrs: ['id'] }], rules, 'scroll-margin-top'), '16px');
  assert.equal(cascadedProp([...docMd, { tag: 'h3', attrs: ['id'] }], rules, 'scroll-margin-top'), '16px');
});

test('reader goBack/goForward syncs sidebar via notifyOnly without duplicate reader opens', async () => {
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const { B, pluginListeners } = loadReader(DOCS, (name, input) => {
    calls.push({ name, input });
    if (name === 'openFile') return { ok: true, path: input.path, id: 'sync-1', opened: true, message: '' };
    return undefined;
  });
  await B.ready;
  await B.openFile('groups/alpha/guide.md');
  pluginListeners.get('bank.open')!({ path: 'knowledge/global/note.md', id: 'ev-2' });
  await new Promise(r => setImmediate(r));

  calls.length = 0;
  await B.goBack();
  assert.ok(calls.some(c => c.name === 'openFile' && c.input.path === 'groups/alpha/guide.md' && c.input.notifyOnly === true));
  pluginListeners.get('bank.open')!({ path: 'groups/alpha/guide.md', id: 'sync-1' });
  await new Promise(r => setImmediate(r));
  assert.equal(calls.filter(c => c.name === 'file').length, 1);

  calls.length = 0;
  await B.goForward();
  assert.ok(calls.some(c => c.name === 'openFile' && c.input.path === 'knowledge/global/note.md' && c.input.notifyOnly === true));
});

test('reader data-copy-code copies text when clipboard exists and toasts error when unavailable', async () => {
  const copied: string[] = [];
  const withClip = loadReader(DOCS, undefined, { navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } } });
  await withClip.B.ready;
  const btn = {
    textContent: 'Chép',
    dataset: { copyCode: '1' },
    matches: () => false,
    closest: (sel: string) => (sel === '.code-wrap' ? { querySelector: (s: string) => (s === 'code' ? { textContent: 'npm test' } : null) } : null),
  };
  for (const fn of withClip.clickListeners) fn({ target: { closest: () => btn } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(copied, ['npm test']);
  assert.equal(btn.textContent, 'Đã chép');

  const noClip = loadReader(DOCS, undefined, { navigator: {} });
  await noClip.B.ready;
  const toasts: string[] = [];
  noClip.B.toast = (msg: string) => { toasts.push(msg); };
  const btnNoClip = {
    textContent: 'Chép',
    dataset: { copyCode: '1' },
    matches: () => false,
    closest: (sel: string) => (sel === '.code-wrap' ? { querySelector: (s: string) => (s === 'code' ? { textContent: 'npm test' } : null) } : null),
  };
  for (const fn of noClip.clickListeners) fn({ target: { closest: () => btnNoClip } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(toasts, ['Không chép được']);
});

test('reader in-Reader data-f and data-learn-open-day clicks sync sidebar with notifyOnly', async () => {
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const { B, fireClick } = loadReader(DOCS, (name, input) => {
    calls.push({ name, input });
    if (name === 'openFile') return { ok: true, path: input.path, id: 'sync-f', opened: true, message: '' };
    if (name === 'openLearn') return { ok: true, mode: input.mode, key: input.key, id: 'sync-l', opened: true, message: '' };
    if (name === 'learnDay') return { day: String(input.day), state: 'empty', count: 0, waiting: 0, failed: 0, recommendedCount: 0, lines: [], unapproved: [] };
    return undefined;
  });
  await B.ready;

  calls.length = 0;
  fireClick({ f: 'groups/alpha/guide.md' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.name === 'openFile' && c.input.path === 'groups/alpha/guide.md' && c.input.notifyOnly === true));

  calls.length = 0;
  fireClick({ learnOpenDay: '2026-12-25' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.name === 'openLearn' && c.input.mode === 'day' && c.input.key === '2026-12-25' && c.input.notifyOnly === true));
});

test('reader goBack does not roll back history when reopening the prior file supersedes pending Back', async () => {
  let deferNextFile = false;
  let releaseBack!: (v: unknown) => void;
  const dayRes = { day: '2026-12-25', state: 'empty', count: 0, waiting: 0, failed: 0, recommendedCount: 0, lines: [], unapproved: [] };
  const { B, el, back, fwd } = loadReader(DOCS, (name, input) => {
    if (name === 'learnDay') return dayRes;
    if (name === 'file' && input.path === 'groups/alpha/guide.md' && deferNextFile) {
      deferNextFile = false;
      return new Promise(resolve => { releaseBack = resolve; });
    }
    return undefined;
  });
  await B.ready;
  await B.openFile('groups/alpha/guide.md');
  await B.openLearn('day', '2026-12-25');

  deferNextFile = true;
  const backPromise = B.goBack();
  await B.openFile('groups/alpha/guide.md');
  releaseBack(DOCS['groups/alpha/guide.md']);
  assert.equal(await backPromise, false);

  assert.equal(el('#rlabel').textContent, 'Bank / Alpha / guide.md');
  assert.deepEqual(structuredClone(B.historyState()), {
    history: ['groups/alpha/guide.md', 'learn:day:2026-12-25'],
    index: 0,
    canBack: false,
    canForward: true,
  });
  assert.equal(back.disabled, true);
  assert.equal(fwd.disabled, false);
});

test('reader goForward does not roll back history when reopening the target entry supersedes pending Forward', async () => {
  let deferNextDay = false;
  let releaseFwd!: (v: unknown) => void;
  const dayRes = { day: '2026-12-25', state: 'empty', count: 0, waiting: 0, failed: 0, recommendedCount: 0, lines: [], unapproved: [] };
  const { B, document, back, fwd } = loadReader(DOCS, (name) => {
    if (name === 'learnDay') {
      if (deferNextDay) {
        deferNextDay = false;
        return new Promise(resolve => { releaseFwd = resolve; });
      }
      return dayRes;
    }
    return undefined;
  });
  await B.ready;
  await B.openFile('groups/alpha/guide.md');
  await B.openLearn('day', '2026-12-25');
  await B.goBack();

  deferNextDay = true;
  const fwdPromise = B.goForward();
  await B.openLearn('day', '2026-12-25');
  releaseFwd(dayRes);
  assert.equal(await fwdPromise, false);

  assert.ok(document.title.includes('Học'));
  assert.deepEqual(structuredClone(B.historyState()), {
    history: ['groups/alpha/guide.md', 'learn:day:2026-12-25'],
    index: 1,
    canBack: true,
    canForward: false,
  });
  assert.equal(back.disabled, false);
  assert.equal(fwd.disabled, true);
});
