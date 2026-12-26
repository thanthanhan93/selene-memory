import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

type JsonObject = Record<string, unknown>;
type RequestImpl = (name: string, input: JsonObject) => unknown;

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
  classList: { _s: Set<string>; add(c: string): void; remove(c: string): void; toggle(c: string, f?: boolean): void; contains(c: string): boolean };
  setAttribute(k: string, v: unknown): void;
  addEventListener(): void;
  focus(): void;
  querySelector(): null;
  [key: string]: unknown;
}
interface FakeEvent {
  target: {
    id?: string;
    value?: string;
    closest?: (selector?: string) => { dataset?: Record<string, string>; matches?: () => boolean } | null;
  };
}
type FakeListener = (event: FakeEvent) => void;

function makeDom() {
  const els = new Map<string, UiEl>();
  const el = (id: string): UiEl => {
    if (!els.has(id)) {
      els.set(id, {
        id,
        innerHTML: '',
        value: '',
        textContent: '',
        hidden: false,
        disabled: false,
        scrollTop: 0,
        scrollLeft: 0,
        dataset: {},
        classList: {
          _s: new Set<string>(),
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          toggle(c, f) { if (f === undefined) { if (this._s.has(c)) this._s.delete(c); else this._s.add(c); } else if (f) this._s.add(c); else this._s.delete(c); },
          contains(c) { return this._s.has(c); },
        },
        setAttribute(k, v) { this[k] = v; },
        addEventListener() {},
        focus() {},
        querySelector: () => null,
      });
    }
    return els.get(id)!;
  };
  const back = { disabled: true, dataset: { nav: 'back' } };
  const fwd = { disabled: true, dataset: { nav: 'forward' } };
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
    querySelector: (s: string) => (s === '[data-nav="back"]' ? back : s === '[data-nav="forward"]' ? fwd : s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: FakeListener) => { listeners.add(type, fn); },
  };
  return { document, el, back, fwd, listeners };
}

function loadSidebar(requestImpl?: RequestImpl) {
  const { document, el, listeners } = makeDom();
  const pluginListeners = new Map<string, (payload: JsonObject) => void>();
  const storageData = new Map<string, unknown>();
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const orca = {
    plugin: {
      request: async (name: string, input: JsonObject) => {
        calls.push({ name, input });
        if (requestImpl) return requestImpl(name, input);
        if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
        if (name === 'learnDays') return { unchanged: false, rev: 'l1', pollMs: 60000, totalWaiting: 0, neverRun: true, days: [], files: [] };
        if (name === 'learnSearch') return { total: 0, results: [] };
        return {};
      },
      on: (ev: string, fn: (payload: JsonObject) => void) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => storageData.get(k) ?? null,
      set: async (k: string, v: unknown) => { storageData.set(k, v); },
      onDidChange: () => {},
    },
  };
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, el, listeners, pluginListeners, calls, storageData };
}

function loadReader(requestImpl?: RequestImpl) {
  const { document, el, back, fwd, listeners } = makeDom();
  const pluginListeners = new Map<string, (payload: JsonObject) => void>();
  const storageData = new Map<string, unknown>();
  const calls: Array<{ name: string; input: JsonObject }> = [];
  const orca = {
    document: { get: async () => ({}) },
    plugin: {
      request: async (name: string, input: JsonObject) => {
        calls.push({ name, input });
        if (requestImpl) return requestImpl(name, input);
        if (name === 'files') return { files: [] };
        if (name === 'currentView') return null;
        if (name === 'currentFile') return { path: '' };
        return {};
      },
      on: (ev: string, fn: (payload: JsonObject) => void) => pluginListeners.set(ev, fn),
    },
    storage: {
      get: async (k: string) => storageData.get(k) ?? null,
      set: async (k: string, v: unknown) => { storageData.set(k, v); },
      onDidChange: () => {},
    },
  };
  const window = { orca, setTimeout: () => 0, clearTimeout: () => {} };
  const context = vm.createContext({ window, document, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'markdown.js', 'learn-reader.js', 'reader.js']) {
    vm.runInContext(readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8'), context, { filename: name });
  }
  return { B: (window as any).Bank, document, el, back, fwd, listeners, pluginListeners, calls, storageData };
}

const makeDay = (overrides: Record<string, unknown> = {}) => ({
  day: '2026-12-25',
  state: 'waiting',
  count: 2,
  waiting: 2,
  failed: 0,
  recommendedCount: 1,
  lines: [
    {
      day: '2026-12-25',
      number: 1,
      op: 'add',
      title: 'Quy tắc deploy',
      situation: 'Khi deploy staging',
      rule: 'Luôn kiểm tra healthcheck',
      reason: 'Tránh rollback muộn',
      recommendation: 'accept',
      decision: { status: 'waiting' },
      targets: [{ target: 'groups/alpha/howto/deploy.md', group: 'alpha', before: '', text: '- Kiểm tra healthcheck', ownerWords: 'nhớ check health' }],
    },
    {
      day: '2026-12-25',
      number: 2,
      op: 'replace',
      title: 'Bỏ bước cũ',
      situation: 'Khi dọn log',
      rule: 'Không xóa log prod',
      reason: 'Cần audit',
      recommendation: null,
      decision: { status: 'waiting' },
      targets: [{ target: 'me.md', group: '', before: '- Xóa log cũ', text: '- Giữ log 30 ngày', ownerWords: 'đừng xóa log' }],
    },
  ],
  unapproved: [],
  ...overrides,
});

const countButtons = (html: string, attr: string) => (html.match(new RegExp(attr, 'g')) || []).length;

test('sidebar Học tab shows badge when totalWaiting > 0 and hides at 0', async () => {
  const { B, el } = loadSidebar();
  await B.ready;
  B.setLearnData({ totalWaiting: 3, neverRun: false, days: [{ day: '2026-12-25', count: 3, waiting: 3, state: 'waiting' }], files: [] });
  B.setTab('learn');
  assert.equal(el('#lbdg').hidden, false);
  assert.equal(el('#lbdg').textContent, '3');

  B.setLearnData({ totalWaiting: 0, neverRun: false, days: [{ day: '2026-12-25', count: 1, waiting: 0, state: 'done' }], files: [] });
  B.render();
  assert.equal(el('#lbdg').hidden, true);
  assert.equal(el('#lbdg').textContent, '');
});

test('sidebar Học tab handles neverRun, 30-day cap with Xem thêm, no chưa duyệt in Theo ngày/Theo file, and XSS escaping', async () => {
  const days = Array.from({ length: 35 }, (_, i) => ({
    day: `2026-11-${String(35 - i).padStart(2, '0')}`,
    count: 2,
    waiting: i === 0 ? 1 : 0,
    unapprovedCount: i === 0 ? 3 : 0,
    state: i === 0 ? 'partly' : 'done',
  }));
  const { B, listeners } = loadSidebar();
  await B.ready;

  B.setTab('learn');
  B.setLearnData({ totalWaiting: 0, neverRun: true, days: [], files: [] });
  assert.ok(B.sidebarHtml().includes('Chưa có lần học nào.'));

  B.setLearnData({
    totalWaiting: 1,
    neverRun: false,
    days,
    files: [
      { target: 'groups/alpha/howto/<script>x</script>.md', count: 4, unapproved: 2 },
      { target: 'me.md', count: 1, unapproved: 0 },
    ],
  });
  B.render();
  const dayHtml = B.sidebarHtml();
  assert.equal(countButtons(dayHtml, 'data-learn-day='), 30);
  assert.ok(dayHtml.includes('Xem thêm (5)'));
  assert.equal(dayHtml.includes('chưa duyệt'), false);

  const click = listeners.get('click')[0];
  click({ target: { closest: () => ({ dataset: { learnMoreDays: '1' } }) } });
  assert.equal(countButtons(B.sidebarHtml(), 'data-learn-day='), 35);

  click({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  const fileHtml = B.sidebarHtml();
  assert.equal(fileHtml.includes('chưa duyệt'), false);
  assert.equal(/<script>/i.test(fileHtml), false);
  assert.ok(fileHtml.includes('&lt;script&gt;x&lt;/script&gt;'));
});

test('sidebar Học tab searches via worker learnSearch and opens via openLearn', async () => {
  const { B, calls, listeners } = loadSidebar(async (name) => {
    if (name === 'files') return { rev: '1', pollMs: 60000, files: [] };
    if (name === 'learnDays') return { unchanged: false, rev: 'l1', pollMs: 60000, totalWaiting: 1, neverRun: false, days: [{ day: '2026-12-25', count: 1, waiting: 1, state: 'waiting' }], files: [{ target: 'groups/alpha/guide.md', count: 1, unapproved: 0 }] };
    if (name === 'learnSearch') {
      return {
        total: 1,
        results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: '<b>Hit</b>', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'check <img src=x>' }],
      };
    }
    return {};
  });
  await B.ready;
  B.setTab('learn');
  listeners.get('input')[0]({ target: { id: 'sq', value: 'health' } });
  B.setLearnResults({
    total: 1,
    results: [{ day: '2026-12-25', number: 1, op: 'add', status: 'waiting', title: '<b>Hit</b>', target: 'groups/alpha/guide.md', group: 'alpha', snippet: 'check <img src=x>' }],
  });
  B.render();
  const html = B.sidebarHtml();
  assert.equal(/<b>Hit<\/b>|<img/i.test(html), false);
  assert.ok(html.includes('&lt;b&gt;Hit&lt;/b&gt;'));

  await B.refresh(true);
  assert.ok(calls.some(c => c.name === 'learnSearch' && c.input.q === 'health'));

  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { learnDay: '2026-12-25' } }) } });
  assert.ok(calls.some(c => c.name === 'openLearn' && c.input.mode === 'day' && c.input.key === '2026-12-25'));
});

test('learn-reader day view renders all 6 states, enforces 2 actions on waiting and 0 on decided/failed, and escapes XSS', async () => {
  const { B } = loadReader();
  await B.ready;

  const neverHtml = B.learnDayHtml(null, { expanded: new Set(), busy: false, neverRun: true });
  assert.ok(neverHtml.includes('Chưa có lần học nào'));

  const emptyHtml = B.learnDayHtml(makeDay({ state: 'empty', count: 0, waiting: 0, recommendedCount: 0, lines: [] }), { expanded: new Set(), busy: false });
  assert.ok(emptyHtml.includes('Ngày này trống'));

  const emptyOutsideHtml = B.learnDayHtml(makeDay({
    state: 'empty',
    count: 0,
    waiting: 0,
    recommendedCount: 0,
    lines: [],
    unapproved: [{ target: 'groups/alpha/guide.md', sha: 'abcdef1234', shortSha: 'abcdef1', at: '2026-12-25T10:00:00Z', lines: [{ sign: '+', text: '- outside' }] }],
  }), { expanded: new Set(), busy: false });
  assert.ok(emptyOutsideHtml.includes('Sửa ngoài tab Học'));
  assert.equal(emptyOutsideHtml.includes('Thay đổi chưa duyệt'), false);
  assert.equal(emptyOutsideHtml.includes('Chưa duyệt'), false);

  const waitHtml = B.learnDayHtml(makeDay(), { expanded: new Set(), busy: false });
  assert.ok(waitHtml.includes('Làm theo gợi ý (1)'));
  assert.equal(countButtons(waitHtml, 'data-learn-decide="accepted"'), 2);
  assert.equal(countButtons(waitHtml, 'data-learn-decide="rejected"'), 2);
  assert.equal(/Hoàn lại|Xét lại|<input|<textarea/i.test(waitHtml), false);

  const retryData = makeDay({
    recommendedCount: 0,
    lines: [{
      ...makeDay().lines[0],
      decision: { status: 'waiting', reason: 'before text not found' },
    }],
  });
  const retryHtml = B.learnDayHtml(retryData, { expanded: new Set(), busy: false });
  assert.ok(retryHtml.includes('class="bad"'));
  assert.ok(retryHtml.includes('before text not found'));

  const partlyData = makeDay({
    state: 'partly',
    waiting: 1,
    lines: [
      makeDay().lines[0],
      {
        ...makeDay().lines[1],
        decision: { status: 'accepted', reason: 'ok' },
      },
    ],
    unapproved: [{ target: 'me.md', sha: 'abcdef1234', shortSha: 'abcdef1', at: '2026-12-25T10:00:00Z', lines: [{ sign: '+', text: '<script>bad</script>' }] }],
  });
  const partlyHtml = B.learnDayHtml(partlyData, { expanded: new Set([2]), busy: false });
  assert.equal(countButtons(partlyHtml, 'data-learn-decide='), 2);
  assert.ok(partlyHtml.includes('Đã nhận'));
  assert.ok(partlyHtml.includes('Sửa ngoài tab Học'));
  assert.equal(partlyHtml.includes('Thay đổi chưa duyệt'), false);
  assert.equal(/<script>/i.test(partlyHtml), false);
  assert.ok(partlyHtml.includes('&lt;script&gt;bad&lt;/script&gt;'));

  const doneData = makeDay({
    state: 'done',
    waiting: 0,
    recommendedCount: 0,
    lines: [
      { ...makeDay().lines[0], decision: { status: 'accepted' } },
      { ...makeDay().lines[1], decision: { status: 'rejected' } },
    ],
  });
  const doneHtml = B.learnDayHtml(doneData, { expanded: new Set([1, 2]), busy: false });
  assert.equal(countButtons(doneHtml, 'data-learn-decide='), 0);
  assert.equal(countButtons(doneHtml, 'data-learn-recs='), 0);
  assert.equal(/Hoàn lại|Xét lại/i.test(doneHtml), false);

  const failedData = makeDay({
    state: 'failed',
    waiting: 0,
    failed: 1,
    recommendedCount: 0,
    lines: [{ ...makeDay().lines[0], decision: { status: 'failed', reason: 'permission denied' } }],
  });
  const failedHtml = B.learnDayHtml(failedData, { expanded: new Set([1]), busy: false });
  assert.equal(countButtons(failedHtml, 'data-learn-decide='), 0);
  assert.ok(failedHtml.includes('Lỗi'));
  assert.ok(failedHtml.includes('permission denied'));
});

test('learn-reader file view renders me.md privacy note, pagination, git history with Sửa ngoài tab Học, and escapes XSS', async () => {
  const { B } = loadReader();
  await B.ready;
  const html = B.learnFileHtml({
    target: 'me.md',
    total: 25,
    offset: 0,
    limit: 20,
    hasMore: true,
    lines: [{ ...makeDay().lines[0], title: '<img src=x>', decision: { status: 'accepted' } }],
    history: [{ sha: '1111111', shortSha: '1111111', at: '2026-12-25T12:00:00Z', subject: 'manual edit', unapproved: true, lines: [{ sign: '+', text: 'new line' }, { sign: '-', text: 'old line' }] }],
  }, { expanded: new Set([1]), busy: false });

  assert.ok(html.includes('không hiện phần còn lại của me.md'));
  assert.ok(html.includes('data-learn-more="me.md"'));
  assert.ok(html.includes('Sửa ngoài tab Học'));
  assert.equal(html.includes('Chưa duyệt'), false);
  assert.equal(/<img/i.test(html), false);
  assert.equal(countButtons(html, 'data-learn-decide='), 0);
});

test('reader navigates back/forward mixing Bank files and Học views', async () => {
  const docs: Record<string, object> = {
    'groups/alpha/guide.md': { path: 'groups/alpha/guide.md', kind: 'guide', group: 'alpha', repo: '', name: 'guide', date: '2026-01-01', format: 'md', body: '# Guide', truncated: false },
  };
  const { B, el, back, fwd, pluginListeners, calls } = loadReader(async (name, input) => {
    if (name === 'files') return { files: Object.values(docs) };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'file') { const p = input.path; return typeof p === 'string' ? docs[p] : undefined; }
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnFile') return { target: input.target, total: 0, offset: 0, limit: 20, hasMore: false, lines: [], history: [] };
    if (name === 'learnDecide') return { ok: true, ...input };
    return {};
  });
  await B.ready;

  await B.openFile('groups/alpha/guide.md');
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha');

  pluginListeners.get('bank.learn')!({ mode: 'day', key: '2026-12-25', id: 'v1' });
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.equal(back.disabled, false);

  await B.openLearn('file', 'me.md');
  assert.ok(el('#rlabel').textContent.includes('me.md'));
  assert.equal(back.disabled, false);
  assert.equal(fwd.disabled, true);

  await B.goBack();
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.equal(fwd.disabled, false);

  await B.goBack();
  assert.equal(el('#rlabel').textContent, 'Bank / Alpha');
  assert.equal(back.disabled, true);

  await B.goForward();
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
  assert.ok(calls.some(c => c.name === 'learnDay' && c.input.day === '2026-12-25'));
});

test('reader preserves scrollTop after Nhận, Bỏ, and Làm theo gợi ý', async () => {
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnDecide') return { ok: true, ...input };
    if (name === 'learnApplyRecs') return { ok: true, applied: [1], skipped: 1, errors: [] };
    return {};
  });
  await B.ready;
  await B.openLearn('day', '2026-12-25');

  const click = listeners.get('click')[0];
  const fireBtn = async (dataset: Record<string, string>) => {
    el('#rmain').scrollTop = 345;
    click({ target: { closest: () => ({ dataset, matches: () => false }) } });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(el('#rmain').scrollTop, 345);
  };

  await fireBtn({ learnDecide: 'accepted', day: '2026-12-25', num: '1' });
  await fireBtn({ learnDecide: 'rejected', day: '2026-12-25', num: '2' });
  await fireBtn({ learnRecs: '2026-12-25' });
});

test('day view groups headings with Chung cho mọi repo last and keeps stored numbers', async () => {
  const { B } = loadReader();
  await B.ready;
  const html = B.learnDayHtml(makeDay({
    lines: [
      { ...makeDay().lines[1], number: 1 },
      { ...makeDay().lines[0], number: 2, targets: [{ target: 'groups/beta/guide.md', group: 'beta', before: '', text: '- B' }] },
      { ...makeDay().lines[0], number: 3 },
    ],
  }), { expanded: new Set(), busy: false });

  const idxAlpha = html.indexOf('>Alpha<');
  const idxBeta = html.indexOf('>Beta<');
  const idxMe = html.indexOf('Chung cho mọi repo');
  assert.ok(idxAlpha > 0 && idxBeta > idxAlpha && idxMe > idxBeta);
  assert.ok(html.includes('#1'));
  assert.ok(html.includes('#2'));
  assert.ok(html.includes('#3'));
});

test('sidebar and reader CSS keep day label left-aligned and header status tag vertically centered', () => {
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  assert.doesNotMatch(sidebarCss, /\.nv\.lr-day \.num,\.nv\.lr-file \.num\{[^}]*margin-left:auto/);
  assert.match(sidebarCss, /\.nv\.lr-day b>\.num:last-child,\.nv\.lr-file b>\.num:last-child\{margin-left:auto\}/);
  assert.match(sidebarCss, /\.nv\.lr-day\.err \.st\{/);
  assert.match(readerCss, /\.lh\{[^}]*align-items:center/);
  assert.match(readerCss, /\.lh h1\{[^}]*line-height:1\.25/);
  assert.match(readerCss, /\.lh \.tag\{[^}]*line-height:1\.25/);
  assert.match(readerCss, /\.tag\.wait\{[^}]*margin-bottom:0/);
});

test('file view shows day per row and clicking a waiting line opens its day', async () => {
  const { B, el, listeners } = loadReader(async (name, input) => {
    if (name === 'files') return { files: [] };
    if (name === 'currentView') return null;
    if (name === 'currentFile') return { path: '' };
    if (name === 'learnDay') return makeDay({ day: input.day });
    if (name === 'learnFile') {
      return {
        target: 'groups/alpha/howto/deploy.md',
        total: 1,
        offset: 0,
        limit: 20,
        hasMore: false,
        lines: [makeDay().lines[0]],
        history: [],
      };
    }
    return {};
  });
  await B.ready;
  await B.openLearn('file', 'groups/alpha/howto/deploy.md');
  const html = el('#rmain').innerHTML;
  assert.ok(html.includes('25/12/2026'));
  assert.ok(html.includes('data-learn-open-day="2026-12-25"'));

  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { learnOpenDay: '2026-12-25' }, matches: () => false }) } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(el('#rlabel').textContent.includes('25/12/2026'));
});

test('sidebar hides group filter #sg in Theo ngày unless search is active, and shows failed days as lỗi', async () => {
  const { B, el, listeners } = loadSidebar();
  await B.ready;
  B.setLearnData({
    totalWaiting: 1,
    neverRun: false,
    days: [{ day: '2026-12-25', count: 1, waiting: 1, failed: 1, state: 'failed' }],
    files: [{ target: 'groups/alpha/guide.md', count: 1, unapproved: 0 }],
  });
  B.setTab('learn');
  assert.equal(el('#sg').hidden, true);

  const dayHtml = B.sidebarHtml();
  assert.ok(dayHtml.includes('class="nv lr-day err"'));
  assert.ok(dayHtml.includes('>lỗi<'));

  listeners.get('input')[0]({ target: { id: 'sq', value: 'abc' } });
  B.render();
  assert.equal(el('#sg').hidden, false);

  listeners.get('input')[0]({ target: { id: 'sq', value: '' } });
  listeners.get('click')[0]({ target: { closest: () => ({ dataset: { lmode: 'files' } }) } });
  assert.equal(el('#sg').hidden, false);
});
