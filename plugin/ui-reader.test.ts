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
  querySelector: (s: string) => unknown;
  [key: string]: unknown;
}

function makeDom() {
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) {
      const classes = new Set<string>();
      const attrs: Record<string, string> = {};
      const listeners: Record<string, Array<(e: any) => void>> = {};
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
        focus() {},
        querySelector: () => null,
      };
      els.set(id, node);
    }
    return els.get(id)!;
  };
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
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s === '[data-nav="back"]' ? back
      : s === '[data-nav="forward"]' ? fwd
        : s === '[data-rmode="doc"]' ? rmodeButtons.doc
          : s === '[data-rmode="raw"]' ? rmodeButtons.raw
            : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? null,
    addEventListener: (type: string, fn: (e: any) => void) => {
      (docListeners[type] ||= []).push(fn);
      if (type === 'click') clickListeners.push(fn);
    },
  };
  return { document, el, back, fwd, rmodeButtons, clickListeners, docListeners };
}

function loadReader(docs: Record<string, object> = {}, requestImpl?: (name: string, input: JsonObject) => unknown, extraContext: Record<string, unknown> = {}) {
  const { document, el, back, fwd, rmodeButtons, clickListeners, docListeners } = makeDom();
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
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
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
  return { B: (window as any).Bank, document, el, back, fwd, rmodeButtons, clickListeners, fireClick, fireClickAt, fireKeyDown, pluginListeners, storageData, triggerStorage: (key: string) => storageListener?.({ key }) };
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

test('reader TOC dropdown toggles, closes on outside click, Escape and link click, and scrolls to the heading', async () => {
  const { B, el, fireClick, fireClickAt, fireKeyDown } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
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
  el('sub').scrollIntoView = (opts: unknown) => { calls.push(opts); };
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
  const { B, el } = loadReader({ ...DOCS, [TOC_DOC.path]: TOC_DOC });
  await B.ready;
  await B.openFile(TOC_DOC.path);
  const main = el('#rmain');
  main.getBoundingClientRect = () => ({ top: 0 });
  const first = el('first'), sub = el('sub'), second = el('second');
  first.getBoundingClientRect = () => ({ top: 10 });
  sub.getBoundingClientRect = () => ({ top: 120 });
  second.getBoundingClientRect = () => ({ top: 240 });
  const before = main.innerHTML;
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· First');
  assert.equal(main.innerHTML, before);

  first.getBoundingClientRect = () => ({ top: -100 });
  sub.getBoundingClientRect = () => ({ top: 40 });
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Sub');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l3 active" href="#sub"'));
  assert.equal(el('#toclist').innerHTML.includes('href="#first" data-toc="first" aria-current'), false);
  assert.equal(main.innerHTML, before);

  second.getBoundingClientRect = () => ({ top: 50 });
  main.fireEvent('scroll');
  assert.equal(el('#tocbtncur').textContent, '· Second');
  assert.ok(el('#toclist').innerHTML.includes('class="toc-l2 active" href="#second"'));
  assert.equal(main.innerHTML, before);
});

test('reader.css scopes balanced 860px margins on #rmain documents, removes inner caps, keeps raw at 960px, and offsets heading scroll', () => {
  const css = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  assert.match(css, /#rmain \.dp:not\(\.raw\)\{[^}]*max-width:860px/);
  assert.match(css, /#rmain \.dp:not\(\.raw\)\{[^}]*margin:0 auto/);
  assert.match(css, /#rmain \.dp:not\(\.raw\) \.md\{[^}]*max-width:none/);
  assert.match(css, /#rmain \.dp:not\(\.raw\) \.sum\{[^}]*max-width:none/);
  assert.match(css, /#rmain \.dp\.raw\{[^}]*max-width:960px/);
  assert.match(css, /#rmain \.md h2\[id\]\{[^}]*scroll-margin-top:/);
  assert.match(css, /#rmain \.md h3\[id\]\{[^}]*scroll-margin-top:/);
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
