import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadTab() {
  const window = {};
  const context = vm.createContext({ window, document: {} });
  for (const name of ['base.js', 'markdown.js']) vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  return /** @type {any} */ (window).Bank;
}

const B = loadTab();

test('markdown turns bank text into inert HTML: tags, event handlers and javascript links stay text', () => {
  const html = B.md('<img src=x onerror="alert(1)"> and <script>alert(2)</script>\n\n[go](javascript:alert(3)) and [ok](https://example.com/a?b=1)\n\n```\n<b onclick="x()">code</b>\n```');
  assert.equal(/<img|<script|<b onclick/i.test(html), false);
  assert.equal(/href="javascript/i.test(html), false);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1" target="_blank" rel="noreferrer">ok<\/a>/);
  assert.match(html, /<pre tabindex="0"><code>&lt;b onclick=&quot;x\(\)&quot;&gt;code&lt;\/b&gt;/);
});

test('a link address cannot close its attribute and inject another one', () => {
  const html = B.inline('[x](https://a.example/"onmouseover="alert(1))');
  assert.equal(/onmouseover=(?!&quot;)/.test(html.replace(/&quot;onmouseover=&quot;/g, '')), false);
  assert.equal((html.match(/"/g) || []).length, 6);
});

test('a ticket key becomes a button only when the board knows the ticket', () => {
  B.refs.keys = { 'AL-1': { project: 'alpha', id: 'al-1' } };
  assert.match(B.inline('see AL-1 and AL-2'), /<button class="ref" data-tk="alpha\/al-1">AL-1<\/button> and AL-2/);
});

test('text helpers escape quotes and angle brackets', () => {
  assert.equal(B.esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(B.plain('**bold** `code` <i>'), 'bold code &lt;i&gt;');
});
