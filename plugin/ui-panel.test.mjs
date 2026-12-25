import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadPanel() {
  const window = {};
  const context = vm.createContext({ window, document: { addEventListener() {} } });
  for (const name of ['base.js', 'markdown.js', 'panel.js']) vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  const B = /** @type {any} */ (window).Bank;
  B.statusControl = () => '';
  return B;
}

const HOSTILE = '01234>yz<b';

/** @param {Record<string, unknown>} over */
const ticket = over => ({
  project: 'alpha', id: 'a-1', key: 'A-1', group: '', title: 'T', kind: 'fix', done: false, doneDate: '', lane: 'ready', assignee: '', created: '2026-01-01',
  waitsOn: '', intent: '', pr: null, prState: null, family: '', familyColor: '', todos: [], comments: [], notes: '', truncated: false, logs: [], parent: null, kids: [], changedMs: Date.now(),
  ...over,
});

test('the created date of a ticket cannot inject markup into the detail pane', () => {
  const html = loadPanel().ticketHtml(ticket({ created: HOSTILE }));
  assert.equal(html.includes('<b/>'), false);
  assert.match(html, /<dt>Tạo<\/dt><dd>&lt;b\/&gt;y<\/dd>/);
});

test('comment dates and the lane in the detail pane are escaped too', () => {
  const html = loadPanel().ticketHtml(ticket({ lane: 'x"><img src=x>', comments: [{ d: HOSTILE, h: '', w: 'owner', t: 'hi' }, { d: HOSTILE, h: '', w: 'bot', t: 'ok' }] }));
  assert.equal(/<img|<b\/>/i.test(html), false);
});

test('a family color named like an Object property gives no custom hue text', () => {
  const B = loadPanel();
  for (const color of ['constructor', '__proto__', 'toString']) assert.equal(B.hs('fam', color).includes('function'), false, color);
  assert.match(B.hs('fam', 'teal'), /^ style="--h:173"$/);
  assert.match(B.hs('fam', 'constructor'), /^ style="--h:\d+"$/);
});
