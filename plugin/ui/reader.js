(() => {
  const B = /** @type {any} */ (window).Bank;
  const { $, esc } = B;
  const TYPE = { guide: 'g', howto: 'h', gfile: 'x', knowledge: 'k' };
  const DEFAULTS = { path: '', history: /** @type {string[]} */ ([]), index: -1, scroll: 0, seenId: '' };

  const store = B.stateStore('state:reader', DEFAULTS);
  let files = /** @type {any[]} */ ([]);
  let history = /** @type {string[]} */ ([]);
  let index = -1;
  let seenId = '';
  let current = /** @type {any} */ (null);
  let reqId = 0;

  B.refs.file = B.fileRefResolver(() => files);

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {string} g */
  const gLabel = g => (g === '' ? 'Dùng chung' : pretty(g));
  /** @param {any} f */
  const fname = f => (f.kind === 'guide' ? 'Hướng dẫn chung' : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : f.name === 'overview' ? 'Tổng quan' : pretty(f.name));
  /** @param {any} f */
  const typeOf = f => /** @type {'g' | 'h' | 'x' | 'k'} */ (TYPE[/** @type {'guide'} */ (f.kind)] || 'x');

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => {
    const path = index >= 0 ? history[index] : '';
    const scroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    return store.save({ path, history: [...history], index, scroll, seenId }, debounce);
  };

  /** @param {string} text @param {string} format */
  function dataBody(text, format) {
    try {
      if (format === 'jsonl') {
        const rows = text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
        return rows.map(o => `<p><span class="soft num">${esc(B.dm(String(o.at || '')))}</span><br>${esc(o.text ?? '')}</p>`).join('') || '<p>Trống.</p>';
      }
      const j = JSON.parse(text);
      const list = (/** @type {unknown} */ x) => `<ul>${[...new Set(Array.isArray(x) ? x : [])].map(r => `<li>${esc(r)}</li>`).join('')}</ul>`;
      return `<h2>Repo</h2>${list(j.repos)}<h2>Bot</h2>${list(j.bots)}`;
    } catch { return `<pre tabindex="0"><code>${esc(text)}</code></pre>`; }
  }

  /** @param {any} f */
  B.fileHtml = f => {
    const body = f.format === 'md' ? B.md(f.body, f.path) : dataBody(f.body, f.format);
    const title = f.kind === 'knowledge' && f.title ? B.inline(f.title, f.path) : esc(f.kind === 'guide' ? `Hướng dẫn chung của ${f.group}` : fname(f));
    return `<div class="dp ty-${typeOf(f)}"><h1>${title}</h1><p class="path num">${esc(f.path)}, sửa ${esc(B.dm(f.date))}</p>`
      + (f.invalidAt ? `<p class="wait">Không còn đúng từ ${esc(B.dm(f.invalidAt))}</p>` : '')
      + (f.kind === 'knowledge' && f.summary ? `<p class="sum">${B.inline(f.summary, f.path)}</p>` : '')
      + `<div class="md">${body}</div>${f.truncated ? '<p class="none">File dài, đã cắt bớt.</p>' : ''}</div>`;
  };

  B.historyState = () => ({ history: [...history], index, canBack: index > 0, canForward: index >= 0 && index < history.length - 1 });

  B.render = () => {
    const back = /** @type {HTMLButtonElement | null} */ (document.querySelector('[data-nav="back"]'));
    const fwd = /** @type {HTMLButtonElement | null} */ (document.querySelector('[data-nav="forward"]'));
    if (back) back.disabled = !(index > 0);
    if (fwd) fwd.disabled = !(index >= 0 && index < history.length - 1);
    const label = $('#rlabel');
    if (label) label.textContent = current ? `Bank / ${gLabel(current.group || '')}` : 'Bank';
    B.renderThemeMenu();
    const main = $('#rmain');
    if (main) main.innerHTML = current ? B.fileHtml(current) : '<p class="rempty">Chọn một file ở thanh Bank bên phải để đọc.</p>';
    document.title = current ? `${fname(current)} | Bank` : 'Bank';
  };

  /** @param {string} path @param {{ push?: boolean, restoring?: boolean, scroll?: number }} [opts] */
  async function loadFile(path, opts = {}) {
    const { push = true, restoring = false, scroll = 0 } = opts;
    const id = ++reqId;
    try {
      const f = await B.request('file', { path });
      if (id !== reqId) return false;
      current = f;
      if (push) {
        if (index < 0 || history[index] !== path) {
          history = history.slice(0, index + 1);
          history.push(path);
          index = history.length - 1;
        }
      }
      B.clearFail();
      persist();
      B.render();
      if ($('#rmain')) $('#rmain').scrollTop = scroll;
      return true;
    } catch (e) {
      if (id !== reqId) return false;
      if (restoring && e && e.code === 'invalid_params') {
        history = history.filter(p => p !== path);
        index = Math.min(index, history.length - 1);
        current = null;
        persist();
        B.render();
        return false;
      }
      B.fail(e);
      return false;
    }
  }

  /** @param {string} path */
  B.openFile = path => loadFile(path, { push: true, scroll: 0 });

  B.goBack = async () => {
    if (index <= 0) return false;
    index -= 1;
    return loadFile(history[index], { push: false, restoring: true, scroll: 0 });
  };

  B.goForward = async () => {
    if (index < 0 || index >= history.length - 1) return false;
    index += 1;
    return loadFile(history[index], { push: false, restoring: true, scroll: 0 });
  };

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('button,a[href]');
    if (!b) return;
    if (b.dataset.nav === 'back') B.goBack();
    else if (b.dataset.nav === 'forward') B.goForward();
    else if (b.dataset.f) B.openFile(b.dataset.f);
    else if (b.matches('a[href^="http"]')) {
      if (B.bridge && B.bridge.shell) { e.preventDefault(); B.bridge.shell.openExternal(b.href).catch(() => {}); }
    }
  });

  const rmain = $('#rmain');
  if (rmain && typeof rmain.addEventListener === 'function') {
    rmain.addEventListener('scroll', () => persist(true), { passive: true });
  }

  if (B.bridge && B.bridge.plugin && typeof B.bridge.plugin.on === 'function') {
    B.bridge.plugin.on('bank.open', (/** @type {any} */ payload) => {
      if (payload && typeof payload.path === 'string') {
        if (typeof payload.id === 'string' && payload.id) seenId = payload.id;
        B.openFile(payload.path);
      }
    });
  }

  B.bindThemeMenu(() => B.render());

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(async ([, saved]) => {
    if (Array.isArray(saved.history)) history = saved.history.filter((/** @type {unknown} */ p) => typeof p === 'string');
    index = typeof saved.index === 'number' && saved.index >= 0 && saved.index < history.length ? saved.index : history.length - 1;
    seenId = typeof saved.seenId === 'string' ? saved.seenId : '';
    const savedPath = typeof saved.path === 'string' ? saved.path : (index >= 0 ? history[index] : '');
    const savedScroll = typeof saved.scroll === 'number' && saved.scroll > 0 ? saved.scroll : 0;

    if (B.bridge && B.bridge.document) B.bridge.document.get().catch(() => {});
    const filesRes = await B.request('files', {}).catch(() => null);
    if (filesRes && Array.isArray(filesRes.files)) files = filesRes.files;

    const cur = await B.request('currentFile', {}).catch(() => null);
    const curPath = cur && typeof cur.path === 'string' ? cur.path : '';
    const curId = cur && typeof cur.id === 'string' ? cur.id : '';
    const hasNewRequest = Boolean(curPath && curId && curId !== seenId);
    if (hasNewRequest) {
      seenId = curId;
      const ok = await loadFile(curPath, { push: true, restoring: false, scroll: 0 });
      if (!ok) B.render();
    } else if (savedPath) {
      const ok = await loadFile(savedPath, { push: index < 0, restoring: true, scroll: savedScroll });
      if (!ok) B.render();
    } else if (curPath && !curId) {
      const ok = await loadFile(curPath, { push: true, restoring: false, scroll: 0 });
      if (!ok) B.render();
    } else {
      B.render();
    }
  });
})();
