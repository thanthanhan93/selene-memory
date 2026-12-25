import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function makeStorage(initial = {}, gate = null) {
  const map = new Map(Object.entries(initial));
  const listeners = [];
  return {
    map,
    api: {
      get: async key => {
        if (gate) await gate;
        return map.has(key) ? structuredClone(map.get(key)) : null;
      },
      set: async (key, val) => {
        map.set(key, structuredClone(val));
        for (const fn of listeners) fn({ key });
      },
      onDidChange: fn => listeners.push(fn),
    },
  };
}

function makeDom() {
  const els = new Map();
  const el = id => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, disabled: false, offsetHeight: 40, offsetLeft: 0, offsetWidth: 200, scrollTop: 0, scrollLeft: 0, style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id);
  };
  const cols = { scrollTop: 0, scrollLeft: 0 };
  const readyIn = { scrollTop: 0, scrollLeft: 0 };
  const main = el('#main');
  main.querySelector = s => (s === '.cols' ? cols : s === '.col.ready .in' ? readyIn : null);
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {}, toggleAttribute() {} },
    querySelector: s => (s === '[data-nav="back"]' ? el('__back') : s === '[data-nav="forward"]' ? el('__fwd') : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  return { document, el, cols, readyIn };
}

function boot(scripts, storageApi, requestImpl) {
  const { document, el, cols, readyIn } = makeDom();
  const window = {
    orca: {
      document: { get: async () => ({}) },
      storage: storageApi,
      plugin: { request: requestImpl, on: () => {} },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of scripts) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: /** @type {any} */ (window).Bank, el, cols, readyIn };
}

test('kanban waits for storage before first draw, restores every field, and clears missing ticket', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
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
  const req = async name => {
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
  let release;
  const gate = new Promise(r => { release = r; });
  const st = makeStorage({
    'state:sidebar': { group: 'alpha', q: 'deploy', open: ['g:alpha', 's:alpha:howto'], current: 'groups/alpha/howto/deploy.md', scroll: 140 },
  }, gate);
  const req = async name => {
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
  assert.equal(el('#slist').scrollTop, 140);
  assert.equal(el('#err').textContent, '');
});

test('reader waits for storage before first draw, restores history/index/scroll, and clears missing file cleanly', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const st = makeStorage({
    'state:reader': { path: 'groups/alpha/guide.md', history: ['groups/alpha/guide.md', 'knowledge/global/note.md'], index: 0, scroll: 90 },
  }, gate);
  const req = async (name, input) => {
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
