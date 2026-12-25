import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadKanban() {
  const window = {};
  const context = vm.createContext({ window, document: {} });
  for (const name of ['base.js', 'kanban.js']) vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  return /** @type {any} */ (window).Bank;
}

test('a ticket without a key shows its long id on the card as a shrinkable label that keeps the full id in its title', () => {
  const B = loadKanban();
  const id = `${'long-ticket-id-'.repeat(5)}end`;
  B.data = { cards: [{ project: 'alpha', id, key: id, title: 'Keyless ticket', kind: 'fix', lane: 'ready', group: '', changedMs: Date.now() }], done: [], groups: [{ name: '' }], total: 1, lanes: [], keys: {}, parentLabel: '' };
  const html = B.kanbanHtml();
  assert.ok(html.includes(`<b class="key" title="${id}">${id}</b>`));
  const css = readFileSync(new URL('./ui/tab.css', import.meta.url), 'utf8');
  assert.match(css, /\.card \.m \.key\{[^}]*overflow:hidden[^}]*text-overflow:ellipsis[^}]*min-width:0/);
});
