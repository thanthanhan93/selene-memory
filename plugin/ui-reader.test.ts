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
  classList: { add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector: (s: string) => unknown;
  [key: string]: unknown;
}

function makeDom() {
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, disabled: false, scrollTop: 0, scrollLeft: 0, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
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
    addEventListener: (type: string, fn: (e: any) => void) => { if (type === 'click') clickListeners.push(fn); },
  };
  return { document, el, back, fwd, rmodeButtons, clickListeners };
}

function loadReader(docs: Record<string, object> = {}, requestImpl?: (name: string, input: JsonObject) => unknown) {
  const { document, el, back, fwd, rmodeButtons, clickListeners } = makeDom();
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
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'learn-reader.js', 'reader.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const fireClick = (dataset: Record<string, string>) => {
    for (const fn of clickListeners) fn({ target: { closest: () => ({ dataset, matches: () => false }) } });
  };
  return { B: (window as any).Bank, document, el, back, fwd, rmodeButtons, fireClick, pluginListeners, storageData, triggerStorage: (key: string) => storageListener?.({ key }) };
}

const DOCS: Record<string, object> = {
  'groups/alpha/guide.md': { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide\nHello', truncated: false, raw: '---\nsummary: Guide\n---\n# Guide\nHello\n', rawTruncated: false },
  'knowledge/global/note.md': { path: 'knowledge/global/note.md', kind: 'knowledge', group: '', repo: 'global', name: 'note', date: '2026-01-02', format: 'md', title: 'Note', summary: 'Sum', body: 'Body', truncated: false, raw: '---\nsummary: Sum\n---\n# Note\n\nBody', rawTruncated: false },
  'groups/alpha/group.json': { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-03', format: 'json', body: '{"repos":["a"],"bots":["b"]}', truncated: false, raw: '{"repos":["a"],"bots":["b"]}', rawTruncated: false },
  'me.md': { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-04', format: 'md', title: 'Me', summary: '', invalidAt: '', body: 'Private preference body', truncated: false, raw: '---\nsummary: Me\n---\n# Me\n\nPrivate preference body', rawTruncated: false },
};

test('reader opens files, navigates back/forward, and handles bank.open events', async () => {
  const { B, back, fwd, el, pluginListeners } = loadReader(DOCS);
  await B.ready;
  assert.deepEqual(structuredClone(B.historyState()), { history: [], index: -1, canBack: false, canForward: false });
  assert.equal(back.disabled, true);
  assert.equal(fwd.disabled, true);

  await B.openFile('groups/alpha/guide.md');
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha');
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
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha');
  assert.equal(back.disabled, true);
  assert.equal(fwd.disabled, false);

  await B.goForward();
  assert.equal(el('#rlabel').textContent, 'Bank / Dùng chung');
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
  assert.equal(el('#rlabel').textContent, 'Bank / Hồ sơ');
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
