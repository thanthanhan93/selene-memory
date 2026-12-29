import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type JsonObject = Record<string, unknown>;
type RequestImpl = (name: string, input: JsonObject) => unknown;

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
  disabled: boolean;
  offsetHeight: number;
  offsetLeft: number;
  offsetWidth: number;
  scrollTop: number;
  scrollLeft: number;
  style: Record<string, unknown>;
  dataset: Record<string, string>;
  classList: { add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector: (s: string) => unknown;
  [key: string]: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function makeStorage(initial: Record<string, Record<string, unknown>> = {}, gate: Promise<unknown> | null = null) {
  const map = new Map<string, Record<string, unknown>>(Object.entries(initial));
  const listeners: Array<(e: { key: string }) => void> = [];
  return {
    map,
    api: {
      get: async (key: string) => {
        if (gate) await gate;
        return map.has(key) ? structuredClone(map.get(key)) : null;
      },
      set: async (key: string, val: unknown) => {
        map.set(key, structuredClone(isRecord(val) ? val : {}));
        for (const fn of listeners) fn({ key });
      },
      onDidChange: (fn: (e: { key: string }) => void) => listeners.push(fn),
    },
  };
}

function makeDom() {
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, disabled: false, offsetHeight: 40, offsetLeft: 0, offsetWidth: 200, scrollTop: 0, scrollLeft: 0, style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id)!;
  };
  const cols = { scrollTop: 0, scrollLeft: 0 };
  const readyIn = { scrollTop: 0, scrollLeft: 0 };
  const main = el('#main');
  main.querySelector = s => (s === '.cols' ? cols : s === '.col.ready .in' ? readyIn : null);
  const listenerMap = new Map<string, FakeListener[]>();
  const listeners = {
    get: (type: string): FakeListener[] => listenerMap.get(type) ?? [],
    add: (type: string, fn: FakeListener) => {
      if (!listenerMap.has(type)) listenerMap.set(type, []);
      listenerMap.get(type)?.push(fn);
    },
  };
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s === '[data-nav="back"]' ? el('__back') : s === '[data-nav="forward"]' ? el('__fwd') : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: FakeListener) => { listeners.add(type, fn); },
  };
  return { document, el, cols, readyIn, listeners };
}

function boot(scripts: string[], storageApi: unknown, requestImpl: RequestImpl, globals: Record<string, unknown> = {}) {
  const { document, el, cols, readyIn, listeners } = makeDom();
  const window = {
    orca: {
      document: { get: async () => ({}) },
      storage: storageApi,
      plugin: { request: requestImpl, on: () => {} },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout, ...globals });
  for (const name of scripts) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, el, cols, readyIn, listeners };
}

test('kanban waits for storage before first draw, restores every field, and clears missing ticket', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const saved = {
    scope: 'g:team',
    parent: 'p-1',
    q: 'needle',
    rail: { triage: true },
    shut: ['ready/team'],
    kidOpen: ['alpha/a-1'],
    pinned: true,
    ticket: { project: 'alpha', id: 'a-1' },
    log: { project: 'alpha', name: '2026-01-01-run.md' },
    full: true,
    scroll: { '.cols': [0, 120], '.col.ready .in': [85, 0] },
  };
  const st = makeStorage({ 'state:kanban': saved }, gate);
  const req = async (name: string) => {
    if (name === 'board') return { rev: '1', pollMs: 60000, cards: [], done: [], groups: [{ name: 'team', count: 0, projects: [] }], total: 0, lanes: [], keys: {}, parentLabel: '' };
    if (name === 'files') return { rev: '1', files: [] };
    if (name === 'ticket' || name === 'log') throw Object.assign(new Error('gone'), { code: 'invalid_params' });
    return {};
  };

  const { B, el, cols, readyIn } = boot(['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'panel.js', 'picker.js', 'tab.js'], st.api, req);
  assert.equal(B.draws, 0);

  release();
  await B.ready;
  assert.ok(B.draws >= 1);
  assert.equal(B.S.r, 'g:team');
  assert.equal(B.S.pa, 'p-1');
  assert.equal(B.S.q, 'needle');
  assert.equal(B.rail.triage, true);
  assert.equal(B.shut.has('ready/team'), true);
  assert.equal(B.kidOpen.has('alpha/a-1'), true);
  assert.equal(B.pickerPinned(), true);
  assert.equal(cols.scrollLeft, 120);
  assert.equal(readyIn.scrollTop, 85);
  assert.equal(B.S.t, null);
  assert.equal(el('#err').textContent, '');
});

test('sidebar waits for storage before first draw and restores filter, search, open nodes, current file, and scroll', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const st = makeStorage({
    'state:sidebar': { group: 'alpha', q: 'deploy', open: ['g:alpha', 's:alpha:howto'], current: 'groups/alpha/howto/deploy.md', scroll: 140 },
  }, gate);
  const req = async (name: string) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [{ path: 'groups/alpha/howto/deploy.md', kind: 'howto', group: 'alpha', repo: '', name: 'deploy', date: '2026-01-01', summary: '', dead: false }] };
    if (name === 'bankSearch') return { total: 1, results: [{ path: 'groups/alpha/howto/deploy.md', kind: 'howto', group: 'alpha', repo: '', name: 'deploy', before: '', hit: 'deploy', after: '' }] };
    return {};
  };

  const { B, el } = boot(['base.js', 'state.js', 'theme.js', 'sidebar.js'], st.api, req);
  assert.equal(el('#slist').innerHTML, '');

  release();
  await B.ready;
  const s = B.getState();
  assert.equal(s.group, 'alpha');
  assert.equal(s.q, 'deploy');
  assert.deepEqual([...s.open], ['g:alpha', 's:alpha:howto']);
  assert.equal(s.current, 'groups/alpha/howto/deploy.md');
  assert.equal(s.showDead, false);
  assert.equal(el('#slist').scrollTop, 140);
  assert.equal(el('#err').textContent, '');

  const req2 = async (name: string) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [{ path: 'knowledge/api/old.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'old', date: '2026-01-01', summary: '', dead: true }] };
    return {};
  };
  const booted = boot(['base.js', 'state.js', 'theme.js', 'sidebar.js'], st.api, req2);
  await booted.B.ready;
  for (const fn of booted.listeners.get('click') || []) fn({ target: { closest: () => ({ dataset: { deadToggle: '1' } }) } });
  assert.equal(st.map.get('state:sidebar')?.showDead, true);
});

test('sidebar restores showDead from storage and persists toggling it off', async () => {
  const st = makeStorage({
    'state:sidebar': { showDead: true },
  });
  const req = async (name: string) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [{ path: 'knowledge/api/old.md', kind: 'knowledge', group: 'alpha', repo: 'api', name: 'old', date: '2026-01-01', summary: '', dead: true }] };
    return {};
  };
  const { B, el, listeners } = boot(['base.js', 'state.js', 'theme.js', 'sidebar.js'], st.api, req);
  await B.ready;
  assert.equal(B.getState().showDead, true);
  assert.ok(el('#slist').innerHTML.includes('Ẩn note đã bỏ (1)'));
  for (const fn of listeners.get('click') || []) fn({ target: { closest: () => ({ dataset: { deadToggle: '1' } }) } });
  assert.equal(B.getState().showDead, false);
  assert.equal(st.map.get('state:sidebar')?.showDead, false);
});

test('reader waits for storage before first draw, restores history/index/scroll, and clears missing file cleanly', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const st = makeStorage({
    'state:reader': { path: 'groups/alpha/guide.md', history: ['groups/alpha/guide.md', 'knowledge/global/note.md'], index: 0, scroll: 90 },
  }, gate);
  const req = async (name: string, input: JsonObject) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') {
      if (input.path === 'groups/alpha/guide.md') return { path: input.path, kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: 'Hello', truncated: false };
      throw Object.assign(new Error('missing'), { code: 'invalid_params' });
    }
    return {};
  };

  const { B, el } = boot(['base.js', 'state.js', 'theme.js', 'markdown.js', 'reader.js'], st.api, req);
  assert.equal(el('#rmain').innerHTML, '');

  release();
  await B.ready;
  assert.deepEqual(structuredClone(B.historyState()), { history: ['groups/alpha/guide.md', 'knowledge/global/note.md'], index: 0, canBack: false, canForward: true });
  assert.equal(el('#rmain').scrollTop, 90);
  assert.equal(el('#err').textContent, '');

  const ok = await B.goForward();
  assert.equal(ok, false);
  assert.equal(el('#err').textContent, '');
  assert.deepEqual([...B.historyState().history], ['groups/alpha/guide.md']);
});

test('reader keeps its Back position and scroll on reload when worker still holds the older sidebar click', async () => {
  const st = makeStorage({
    'state:reader': {
      path: 'groups/alpha/howto/howto-2.md',
      history: ['groups/alpha/howto/howto-2.md', 'groups/alpha/howto/howto-3.md'],
      index: 0,
      scroll: 700,
      seenId: 'req-2',
    },
  });
  const docs: Record<string, object> = {
    'groups/alpha/howto/howto-2.md': { path: 'groups/alpha/howto/howto-2.md', kind: 'howto', group: 'alpha', repo: '', name: 'howto-2', date: '2026-01-01', format: 'md', body: 'Two', truncated: false },
    'groups/alpha/howto/howto-3.md': { path: 'groups/alpha/howto/howto-3.md', kind: 'howto', group: 'alpha', repo: '', name: 'howto-3', date: '2026-01-02', format: 'md', body: 'Three', truncated: false },
  };
  const req = async (name: string, input: JsonObject) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentFile') return { path: 'groups/alpha/howto/howto-3.md', id: 'req-2' };
    if (name === 'file') { const p = input.path; return typeof p === 'string' ? docs[p] : undefined; }
    return {};
  };

  const { B, el } = boot(['base.js', 'state.js', 'theme.js', 'markdown.js', 'reader.js'], st.api, req);
  await B.ready;
  assert.deepEqual(structuredClone(B.historyState()), {
    history: ['groups/alpha/howto/howto-2.md', 'groups/alpha/howto/howto-3.md'],
    index: 0,
    canBack: false,
    canForward: true,
  });
  assert.equal(el('#rmain').scrollTop, 700);
  assert.ok(el('#rmain').innerHTML.includes('Two'));
});

test('reader opens an unseen sidebar click that arrived while the reader was closed', async () => {
  const st = makeStorage({
    'state:reader': {
      path: 'groups/alpha/howto/howto-2.md',
      history: ['groups/alpha/howto/howto-2.md'],
      index: 0,
      scroll: 700,
      seenId: 'req-1',
    },
  });
  const docs: Record<string, object> = {
    'groups/alpha/howto/howto-2.md': { path: 'groups/alpha/howto/howto-2.md', kind: 'howto', group: 'alpha', repo: '', name: 'howto-2', date: '2026-01-01', format: 'md', body: 'Two', truncated: false },
    'groups/alpha/howto/howto-3.md': { path: 'groups/alpha/howto/howto-3.md', kind: 'howto', group: 'alpha', repo: '', name: 'howto-3', date: '2026-01-02', format: 'md', body: 'Three', truncated: false },
  };
  const req = async (name: string, input: JsonObject) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentFile') return { path: 'groups/alpha/howto/howto-3.md', id: 'req-2' };
    if (name === 'file') { const p = input.path; return typeof p === 'string' ? docs[p] : undefined; }
    return {};
  };

  const { B, el } = boot(['base.js', 'state.js', 'theme.js', 'markdown.js', 'reader.js'], st.api, req);
  await B.ready;
  assert.deepEqual(structuredClone(B.historyState()), {
    history: ['groups/alpha/howto/howto-2.md', 'groups/alpha/howto/howto-3.md'],
    index: 1,
    canBack: true,
    canForward: false,
  });
  assert.equal(el('#rmain').scrollTop, 0);
  assert.ok(el('#rmain').innerHTML.includes('Three'));
});

test('kanban waits until board data renders before restoring scroll positions', async () => {
  const st = makeStorage({
    'state:kanban': {
      scope: '',
      parent: '',
      q: '',
      rail: {},
      shut: [],
      kidOpen: [],
      pinned: false,
      ticket: null,
      log: null,
      full: false,
      scroll: { '.cols': [0, 120], '.col.ready .in': [300, 0] },
    },
  });
  const cols = { scrollTop: 0, scrollLeft: 0 };
  const readyIn = { scrollTop: 0, scrollLeft: 0 };
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, disabled: false, offsetHeight: 40, offsetLeft: 0, offsetWidth: 200, scrollTop: 0, scrollLeft: 0, style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id)!;
  };
  const main = el('#main');
  main.querySelector = s => {
    if (s === '.cols') return main.innerHTML.includes('class="cols"') ? cols : null;
    if (s === '.col.ready .in') return main.innerHTML.includes('class="col ready "') ? readyIn : null;
    return null;
  };
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const window = {
    orca: {
      document: { get: async () => ({}) },
      storage: st.api,
      plugin: {
        request: async (name: string) => {
          if (name === 'board') return { rev: '1', pollMs: 60000, cards: [{ project: 'alpha', id: 'a-1', key: 'A-1', title: 'One', kind: 'feat', lane: 'ready', group: '', changedMs: Date.now() }], done: [], groups: [{ name: '', count: 1, projects: [{ name: 'alpha', count: 1 }] }], total: 1, lanes: ['ready'], keys: {}, parentLabel: '' };
          if (name === 'files') return { rev: '1', files: [] };
          return {};
        },
        on: () => {},
      },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'panel.js', 'picker.js', 'tab.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const B = (window as any).Bank;
  await B.ready;
  assert.equal(cols.scrollLeft, 120);
  assert.equal(readyIn.scrollTop, 300);
});

test('kanban opens a saved ticket panel before applying sideways scroll so the browser does not clamp it to 0', async () => {
  const st = makeStorage({
    'state:kanban': {
      scope: '',
      parent: '',
      q: '',
      rail: {},
      shut: [],
      kidOpen: [],
      pinned: false,
      ticket: { project: 'alpha', id: 'a-1' },
      log: null,
      full: false,
      scroll: { '.cols': [0, 120], '.col.ready .in': [300, 0] },
    },
  });
  let panelOpen = false;
  let colsLeft = 0;
  const cols = {
    scrollTop: 0,
    get scrollLeft() { return colsLeft; },
    set scrollLeft(v) { colsLeft = panelOpen ? v : 0; },
  };
  const readyIn = { scrollTop: 0, scrollLeft: 0 };
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) {
      els.set(id, {
        id, innerHTML: '', value: '', textContent: '', hidden: false, disabled: false,
        offsetHeight: 40, offsetLeft: 0, offsetWidth: 200, scrollTop: 0, scrollLeft: 0,
        style: {}, dataset: {},
        classList: {
          add() {},
          remove() {},
          toggle(cls, on) { if (id === '#panel' && cls === 'open') panelOpen = !!on; },
        },
        setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null,
      });
    }
    return els.get(id)!;
  };
  const main = el('#main');
  main.querySelector = s => {
    if (s === '.cols') return main.innerHTML.includes('class="cols"') ? cols : null;
    if (s === '.col.ready .in') return main.innerHTML.includes('class="col ready "') ? readyIn : null;
    return null;
  };
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {} },
    querySelector: (s: string) => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const ticketDoc = {
    project: 'alpha', id: 'a-1', key: 'A-1', group: '', title: 'One', kind: 'feat',
    done: false, doneDate: '', lane: 'ready', assignee: '', created: '2026-01-01',
    waitsOn: '', intent: 'Do it', pr: null, prState: null, family: '', familyColor: '',
    todos: [], comments: [], notes: '', truncated: false, logs: [], parent: null, kids: [], changedMs: Date.now(),
  };
  const window = {
    orca: {
      document: { get: async () => ({}) },
      storage: st.api,
      plugin: {
        request: async (name: string) => {
          if (name === 'board') return { rev: '1', pollMs: 60000, cards: [{ project: 'alpha', id: 'a-1', key: 'A-1', title: 'One', kind: 'feat', lane: 'ready', group: '', changedMs: Date.now() }], done: [], groups: [{ name: '', count: 1, projects: [{ name: 'alpha', count: 1 }] }], total: 1, lanes: ['ready'], keys: {}, parentLabel: '' };
          if (name === 'files') return { rev: '1', files: [] };
          if (name === 'ticket') return ticketDoc;
          return {};
        },
        on: () => {},
      },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'drag.js', 'panel.js', 'picker.js', 'tab.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  const B = (window as any).Bank;
  await B.ready;
  assert.equal(panelOpen, true);
  assert.equal(cols.scrollLeft, 120);
  assert.equal(readyIn.scrollTop, 300);
});

test('kanban still draws board cards and shows the error when reading the saved ticket fails', async () => {
  const st = makeStorage({
    'state:kanban': {
      scope: '',
      parent: '',
      q: '',
      rail: {},
      shut: [],
      kidOpen: [],
      pinned: false,
      ticket: { project: 'alpha', id: 'a-1' },
      log: null,
      full: false,
      scroll: { '.cols': [0, 0], '.col.ready .in': [0, 0] },
    },
  });
  const req = async (name: string) => {
    if (name === 'board') return { rev: '1', pollMs: 60000, cards: [{ project: 'alpha', id: 'a-1', key: 'A-1', title: 'Visible Card', kind: 'feat', lane: 'ready', group: '', changedMs: Date.now() }], done: [], groups: [{ name: '', count: 1, projects: [{ name: 'alpha', count: 1 }] }], total: 1, lanes: ['ready'], keys: {}, parentLabel: '' };
    if (name === 'files') return { rev: '1', files: [] };
    if (name === 'ticket') throw new Error('made-up read error');
    return {};
  };

  const { B, el } = boot(['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'drag.js', 'panel.js', 'picker.js', 'tab.js'], st.api, req);
  await B.ready;
  assert.ok(el('#main').innerHTML.includes('Visible Card'));
  assert.ok(el('#err').textContent.includes('made-up read error'));
});

test('kanban data-copy-code copies code text, toasts on unavailable or rejected clipboard, and tab loads code-wrap styles', async () => {
  const tabHtml = readFileSync(new URL('./ui/tab.html', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const tabCss = readFileSync(new URL('./ui/tab.css', import.meta.url), 'utf8');
  assert.ok(tabHtml.includes('href="theme.css"'));
  assert.ok(themeCss.includes('.code-wrap') || tabCss.includes('.code-wrap'), 'Kanban stylesheet styles .code-wrap');
  assert.ok(themeCss.includes('.code-copy') || tabCss.includes('.code-copy'), 'Kanban stylesheet styles .code-copy');

  const req = async (name: string) => {
    if (name === 'board') return { rev: '1', pollMs: 60000, cards: [], done: [], groups: [], total: 0, lanes: ['ready'], keys: {}, parentLabel: '' };
    if (name === 'files') return { rev: '1', files: [] };
    return {};
  };
  const makeBtn = (text: string) => ({
    textContent: 'Chép',
    dataset: { copyCode: '1' },
    matches: () => false,
    closest: (sel: string) => (sel === '.code-wrap' ? { querySelector: (s: string) => (s === 'code' ? { textContent: text } : null) } : null),
  });

  const copied: string[] = [];
  const withClip = boot(
    ['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'panel.js', 'picker.js', 'tab.js'],
    makeStorage().api,
    req,
    { navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } } },
  );
  await withClip.B.ready;
  const okBtn = makeBtn('npm test');
  for (const fn of withClip.listeners.get('click')) fn({ target: { closest: () => okBtn } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(copied, ['npm test']);
  assert.equal(okBtn.textContent, 'Đã chép');

  const noClip = boot(
    ['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'panel.js', 'picker.js', 'tab.js'],
    makeStorage().api,
    req,
    { navigator: {} },
  );
  await noClip.B.ready;
  const noClipToasts: string[] = [];
  noClip.B.toast = (msg: string) => { noClipToasts.push(msg); };
  for (const fn of noClip.listeners.get('click')) fn({ target: { closest: () => makeBtn('npm test') } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(noClipToasts, ['Không chép được']);

  const rejectClip = boot(
    ['base.js', 'state.js', 'theme.js', 'markdown.js', 'kanban.js', 'panel.js', 'picker.js', 'tab.js'],
    makeStorage().api,
    req,
    { navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } } },
  );
  await rejectClip.B.ready;
  const rejectToasts: string[] = [];
  rejectClip.B.toast = (msg: string) => { rejectToasts.push(msg); };
  for (const fn of rejectClip.listeners.get('click')) fn({ target: { closest: () => makeBtn('npm test') } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(rejectToasts, ['Không chép được']);
});
