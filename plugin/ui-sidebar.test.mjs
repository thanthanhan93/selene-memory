import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function makeDom() {
  const els = new Map();
  const el = id => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, scrollTop: 0, scrollLeft: 0, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id);
  };
  const listeners = new Map();
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {}, toggleAttribute() {} },
    querySelector: s => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  return { document, el, listeners };
}

function loadSidebar(files = [], requestImpl) {
  const { document, el, listeners } = makeDom();
  const pluginListeners = new Map();
  const orca = {
    plugin: {
      request: requestImpl || (async name => (name === 'files' ? { rev: '1', pollMs: 60000, files } : { results: [], total: 0 })),
      on: (ev, fn) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async () => null,
      set: async () => {},
      onDidChange: () => {},
    },
  };
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: /** @type {any} */ (window).Bank, el, listeners, pluginListeners };
}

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
  const html = B.sidebarHtml();
  assert.equal(/<img|<script/i.test(html), false);
  assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));

  B.setResults({
    total: 1,
    results: [{ path: 'knowledge/global/x.md', kind: 'knowledge', group: '', repo: 'global', name: 'x', before: '<b>', hit: 'match', after: '</b>' }],
  });
  listeners.get('input')[0]({ target: { id: 'sq', value: 'match' } });
  const sHtml = B.sidebarHtml();
  assert.equal(/<b>match<\/b>/.test(sHtml), false);
  assert.ok(sHtml.includes('&lt;b&gt;<mark>match</mark>&lt;/b&gt;'));
});
