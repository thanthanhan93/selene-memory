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
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s === '[data-nav="back"]' ? back : s === '[data-nav="forward"]' ? fwd : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  return { document, el, back, fwd };
}

function loadReader(docs: Record<string, object> = {}) {
  const { document, el, back, fwd } = makeDom();
  const pluginListeners = new Map<string, PluginListener>();
  let storageListener: ((e: { key: string }) => void) | null = null;
  const storageData = new Map<string, unknown>();
  const orca = {
    document: { get: async () => ({}) },
    plugin: {
      request: async (name: string, input: JsonObject) => {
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
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'reader.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, document, el, back, fwd, pluginListeners, storageData, triggerStorage: (key: string) => storageListener?.({ key }) };
}

const DOCS: Record<string, object> = {
  'groups/alpha/guide.md': { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide\nHello', truncated: false },
  'knowledge/global/note.md': { path: 'knowledge/global/note.md', kind: 'knowledge', group: '', repo: 'global', name: 'note', date: '2026-01-02', format: 'md', title: 'Note', summary: 'Sum', body: 'Body', truncated: false },
  'groups/alpha/group.json': { path: 'groups/alpha/group.json', kind: 'gfile', group: 'alpha', repo: '', name: 'group', date: '2026-01-03', format: 'json', body: '{"repos":["a"],"bots":["b"]}', truncated: false },
  'me.md': { path: 'me.md', kind: 'me', group: '', repo: '', name: 'me', date: '2026-01-04', format: 'md', title: 'Me', summary: '', invalidAt: '', body: 'Private preference body', truncated: false },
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
