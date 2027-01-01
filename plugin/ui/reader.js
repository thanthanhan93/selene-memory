(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { $, esc } = B;
  const TYPE = { guide: 'g', howto: 'h', gfile: 'x', knowledge: 'k' };
  const DEFAULTS = { path: '', history: /** @type {string[]} */ ([]), index: -1, scroll: 0, seenId: '' };

  const store = B.stateStore('state:reader', DEFAULTS);
  let files = /** @type {import('../protocol.ts').BankFileRow[]} */ ([]);
  let history = /** @type {string[]} */ ([]);
  let index = -1;
  let seenId = '';
  let current = /** @type {import('../protocol.ts').FileResponse | null} */ (null);
  let currentLearn = /** @type {{ mode: 'day'|'file', key: string, data: any } | null} */ (null);
  let mode = /** @type {'doc' | 'raw'} */ ('doc');
  let expandedSet = new Set();
  let expandedCommits = new Set();
  let openMonths = new Set();
  let tocItems = /** @type {Array<{ id: string, level: number, text: string }>} */ ([]);
  let tocActiveId = '';
  let tocJumpId = '';
  let tocScrollTop = 0;
  let tocFocusReturn = false;
  let tocContext = '';
  let tocOpen = false;
  let fileStatus = /** @type {import('../protocol.ts').LearnFileStatus} */ ('accepted');
  let fileQ = '';
  let loadedStatus = /** @type {import('../protocol.ts').LearnFileStatus} */ ('accepted');
  let loadedQ = '';
  let fileReq = 0;
  let fileOffset = 0;
  let fileLoading = false;
  let fileOpening = false;
  let learnBusy = false;
  let reqId = 0;
  let lqTimer = 0;
  let lqComposing = false;
  let jumpTimer = 0;
  let resetDayFilter = false;
  const FILE_LIMIT = 10;
  const MORE_LIMIT = Number(B.learnMoreLimit);
  const GIT_LIMIT = 10;
  const LQ_DEBOUNCE_MS = 180;

  B.refs.file = B.fileRefResolver(() => files);

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {string} g */
  const gLabel = g => (g === '' ? 'Dùng chung' : pretty(g));
  /** @param {string} d */
  const dmy = d => (d && d.length >= 10 ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d || '');
  /** @param {any} f */
  const fname = f => (f.kind === 'me' ? 'Hồ sơ' : f.kind === 'guide' ? 'Hướng dẫn chung' : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : f.name === 'overview' ? 'Tổng quan' : pretty(f.name));
  /** @param {any} f */
  const typeOf = f => /** @type {'g' | 'h' | 'x' | 'k'} */ (TYPE[/** @type {'guide'} */ (f.kind)] || 'x');
  /** @param {'day'|'file'} mode @param {string} key */
  const encodeLearn = (mode, key) => `learn:${mode}:${key}`;
  /** @param {string} entry @returns {{ kind: 'learn', mode: 'day' | 'file', key: string } | { kind: 'file', path: string }} */
  const parseHistEntry = entry => {
    if (typeof entry === 'string' && entry.startsWith('learn:day:')) {
      return { kind: 'learn', mode: /** @type {'day'} */ ('day'), key: entry.slice('learn:day:'.length) };
    }
    if (typeof entry === 'string' && entry.startsWith('learn:file:')) {
      return { kind: 'learn', mode: /** @type {'file'} */ ('file'), key: entry.slice('learn:file:'.length) };
    }
    return { kind: 'file', path: entry };
  };

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => {
    const path = index >= 0 ? history[index] : '';
    const scroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    return store.save({ path, history: [...history], index, scroll, seenId }, debounce);
  };

  const FOCUS_ATTRS = [
    ['learnKey', 'data-learn-key'],
    ['learnDecide', 'data-learn-decide'],
    ['day', 'data-day'],
    ['num', 'data-num'],
    ['learnRecs', 'data-learn-recs'],
    ['learnToggle', 'data-learn-toggle'],
    ['learnCommit', 'data-learn-commit'],
    ['learnMonth', 'data-learn-month'],
    ['learnStatus', 'data-learn-status'],
    ['learnFilter', 'data-learn-filter'],
    ['learnMore', 'data-learn-more'],
    ['learnMoreCommits', 'data-learn-more-commits'],
    ['learnOpenDay', 'data-learn-open-day'],
    ['rmode', 'data-rmode'],
    ['f', 'data-f'],
    ['toc', 'data-toc'],
    ['tocToggle', 'data-toc-toggle'],
    ['copyCode', 'data-copy-code'],
  ];

  /** @param {any} node @returns {string} */
  function focusIdentityOf(node) {
    const main = $('#rmain');
    if (!node || node === main || node === document.body || node === document.documentElement) return '';
    if (main && typeof main.contains === 'function' && !main.contains(node)) return '';
    const ds = node.dataset;
    if (!ds) return '';
    const parts = [];
    for (const [key, attr] of FOCUS_ATTRS) {
      const value = ds[key];
      if (typeof value === 'string' && value && !/["\\]/.test(value)) parts.push(`[${attr}="${value}"]`);
    }
    if (typeof node.id === 'string' && node.id && !/["\\\s#]/.test(node.id)) parts.push(`#${node.id}`);
    return parts.join('');
  }

  /** @param {any} node @returns {boolean} */
  function focusNode(node) {
    if (!node || node.disabled || typeof node.focus !== 'function') return false;
    node.focus();
    return true;
  }

  function focusMain() {
    const main = $('#rmain');
    if (main && typeof main.focus === 'function') main.focus();
  }

  function focusMainWhenOutside() {
    const main = $('#rmain');
    if (!main || typeof main.focus !== 'function') return;
    const active = /** @type {any} */ (document.activeElement);
    if (active === main) return;
    if (active && active !== document.body && active !== document.documentElement) {
      if (typeof main.contains === 'function' && main.contains(active)) return;
      if (focusIdentityOf(active)) return;
    }
    main.focus();
  }

  /** @param {string} sel @returns {boolean} */
  function restoreFocus(sel) {
    if (!sel) return false;
    const main = $('#rmain');
    return focusNode(main && typeof main.querySelector === 'function' ? main.querySelector(sel) : null);
  }

  /** @param {string} p */
  const fileBase = p => String(p || '').slice(String(p || '').lastIndexOf('/') + 1);

  /** @param {string} text @param {string} format @param {string} [name] */
  function dataBody(text, format, name = '') {
    try {
      if (format === 'jsonl') {
        const rows = text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
        if (!rows.length) return '<p>Trống.</p>';
        const isCases = name === 'cases' || rows.some(o => o && (typeof o.rule === 'string' || typeof o.lesson === 'string' || typeof o.status === 'string'));
        if (isCases) {
          return rows.map(o => {
            if (o && typeof o.rule === 'string') {
              const date = `<span class="soft num">${esc(B.dm(String(o.date || '')))}</span>`;
              return `<article class="case-card"><div class="case-h">${date}</div><div class="case-lesson">${esc(o.rule)}</div></article>`;
            }
            const st = o.status === 'active'
              ? '<span class="tag ok">Đang dùng</span>'
              : o.status === 'dropped'
                ? '<span class="tag no">Đã bỏ</span>'
                : o.status ? `<span class="tag">${esc(String(o.status))}</span>` : '';
            const count = Number(o.count) > 1 ? `<span class="tag num">×${esc(o.count)}</span>` : '';
            const date = `<span class="soft num">${esc(B.dm(String(o.at || '')))}</span>`;
            const lesson = o.lesson ? `<div class="case-lesson">${esc(o.lesson)}</div>` : '';
            const rawText = o.text ? String(o.text) : '';
            const quote = rawText && rawText !== String(o.lesson || '')
              ? `<div class="case-quote">${lesson ? `“${esc(rawText)}”` : esc(rawText)}</div>`
              : '';
            return `<article class="case-card"><div class="case-h">${st}${count}${date}</div>${lesson}${quote}</article>`;
          }).join('');
        }
        return rows.map(o => `<p><span class="soft num">${esc(B.dm(String(o.at || '')))}</span><br>${esc(o.text ?? '')}</p>`).join('');
      }
      const j = JSON.parse(text);
      const list = (/** @type {unknown} */ x) => `<ul>${[...new Set(Array.isArray(x) ? x : [])].map(r => `<li>${esc(r)}</li>`).join('')}</ul>`;
      return `<h2>Repo</h2>${list(j.repos)}<h2>Bot</h2>${list(j.bots)}`;
    } catch { return `<pre tabindex="0"><code>${esc(text)}</code></pre>`; }
  }

  /** @param {string} src */
  function tocItemsOf(src) {
    if (typeof B.mdToc !== 'function') return [];
    const items = B.mdToc(src);
    return Array.isArray(items) && items.length >= 3 ? items : [];
  }

  function syncTocDom() {
    const wrap = $('#tocwrap');
    const btn = $('#tocbtn');
    const cur = $('#tocbtncur');
    const pop = $('#tocpop');
    const head = $('#tocpoph');
    const list = $('#toclist');
    const visible = tocItems.length >= 3;
    if (wrap) wrap.hidden = !visible;
    if (!visible) {
      tocOpen = false;
      tocFocusReturn = false;
      if (btn) btn.setAttribute('aria-expanded', 'false');
      if (pop) pop.hidden = true;
      if (cur) cur.textContent = '';
      if (head) head.textContent = '';
      if (list) list.innerHTML = '';
      return;
    }
    const active = tocItems.find(it => it.id === tocActiveId) || tocItems[0];
    if (btn) btn.setAttribute('aria-expanded', String(tocOpen));
    if (pop) pop.hidden = !tocOpen;
    if (head) head.textContent = `Mục lục (${tocItems.length})`;
    if (cur) cur.textContent = active ? `· ${active.text}` : '';
    if (list) {
      const focused = /** @type {any} */ (document.activeElement);
      const focusedToc = tocOpen && focused && focused.dataset && typeof focused.dataset.toc === 'string' ? focused.dataset.toc : '';
      list.innerHTML = tocItems.map(h => {
        const on = !!active && h.id === active.id;
        return `<a class="toc-l${h.level}${on ? ' active' : ''}" href="#${esc(h.id)}" data-toc="${esc(h.id)}"${on ? ' aria-current="true"' : ''}>${esc(h.text)}</a>`;
      }).join('');
      if (focusedToc) {
        for (const a of Array.from(list.querySelectorAll('a[data-toc]'))) {
          const link = /** @type {any} */ (a);
          if (link.dataset && link.dataset.toc === focusedToc && typeof link.focus === 'function') {
            link.focus();
            break;
          }
        }
      }
    }
    keepTocBtnFocused();
  }

  function keepTocBtnFocused() {
    if (!tocFocusReturn || tocOpen) return;
    const btn = $('#tocbtn');
    if (!btn || typeof btn.focus !== 'function') return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    btn.focus();
  }

  /** @param {string} id */
  function tocHeading(id) {
    const main = $('#rmain');
    if (!main || typeof main.querySelectorAll !== 'function') return null;
    for (const h of /** @type {any[]} */ (Array.from(main.querySelectorAll('h2[id],h3[id]')))) {
      if (h && h.id === id) return /** @type {any} */ (h);
    }
    return null;
  }

  /** @param {any} main */
  function atScrollBottom(main) {
    if (typeof main.scrollHeight !== 'number' || typeof main.clientHeight !== 'number' || typeof main.scrollTop !== 'number') return false;
    const max = main.scrollHeight - main.clientHeight;
    return max > 0 && main.scrollTop >= max - 1;
  }

  /** @param {any} main */
  function noteTocScroll(main) {
    const top = typeof main.scrollTop === 'number' ? main.scrollTop : 0;
    if (tocJumpId && top < tocScrollTop - 1) tocJumpId = '';
    tocScrollTop = top;
  }

  /** @param {number} cutoff */
  function clampedTocId(cutoff) {
    if (!tocJumpId || !tocItems.some(it => it.id === tocJumpId)) return '';
    const node = tocHeading(tocJumpId);
    if (!node || typeof node.getBoundingClientRect !== 'function') return '';
    return node.getBoundingClientRect().top > cutoff ? tocJumpId : '';
  }

  function activeTocId() {
    const main = $('#rmain');
    if (!main || typeof main.getBoundingClientRect !== 'function') return tocItems[0].id;
    const cutoff = main.getBoundingClientRect().top + 70;
    let cur = tocItems[0].id;
    for (const it of tocItems) {
      const node = tocHeading(it.id);
      if (node && typeof node.getBoundingClientRect === 'function' && node.getBoundingClientRect().top <= cutoff) cur = it.id;
    }
    if (!atScrollBottom(main)) return cur;
    return clampedTocId(cutoff) || tocItems[tocItems.length - 1].id;
  }

  function updateTocActiveOnScroll() {
    if (tocItems.length < 3) return;
    const main = $('#rmain');
    if (!main || typeof main.getBoundingClientRect !== 'function') return;
    const cur = activeTocId();
    if (cur === tocActiveId) return;
    tocActiveId = cur;
    syncTocDom();
  }

  /** @param {number} y */
  function restoreScroll(y) {
    const main = $('#rmain');
    if (main) main.scrollTop = y;
    tocScrollTop = main && typeof main.scrollTop === 'number' ? main.scrollTop : 0;
    updateTocActiveOnScroll();
  }

  /** @param {string} hash @returns {string} */
  function tocIdFromHash(hash) {
    const raw = hash.startsWith('#') ? hash.slice(1) : '';
    if (!raw) return '';
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  /** @param {string} oldURL @param {string} newURL */
  function emitHashChange(oldURL, newURL) {
    if (typeof window.dispatchEvent !== 'function') return;
    if (typeof window.HashChangeEvent === 'function') {
      window.dispatchEvent(new window.HashChangeEvent('hashchange', { oldURL, newURL }));
      return;
    }
    if (typeof window.Event === 'function') {
      const ev = new window.Event('hashchange');
      try {
        Object.defineProperty(ev, 'oldURL', { value: oldURL });
        Object.defineProperty(ev, 'newURL', { value: newURL });
      } catch { /* non-extensible event */ }
      window.dispatchEvent(ev);
    }
  }

  /** @param {string} id */
  function setTocHash(id) {
    const hash = `#${id}`;
    const loc = window.location;
    if (!loc) return;
    if (tocIdFromHash(typeof loc.hash === 'string' ? loc.hash : '') === id) return;
    const oldURL = typeof loc.href === 'string' ? loc.href : '';
    if (window.history && typeof window.history.pushState === 'function') {
      try {
        window.history.pushState(null, '', hash);
        emitHashChange(oldURL, typeof loc.href === 'string' ? loc.href : hash);
        return;
      } catch { /* opaque origin */ }
    }
    loc.hash = hash;
  }

  function syncTocFromHash() {
    const loc = window.location;
    const hash = loc && typeof loc.hash === 'string' ? loc.hash : '';
    const id = tocIdFromHash(hash);
    if (!id || id === tocActiveId || !tocItems.some(it => it.id === id)) return;
    const target = tocHeading(id);
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
    tocActiveId = id;
    tocJumpId = id;
    syncTocDom();
  }

  function focusTocBtn() {
    const btn = $('#tocbtn');
    if (btn && typeof btn.focus === 'function') btn.focus();
  }

  /** @param {string} id */
  function jumpToToc(id) {
    const target = tocHeading(id);
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (tocItems.some(it => it.id === id)) {
      tocActiveId = id;
      tocJumpId = id;
    }
    tocOpen = false;
    tocFocusReturn = true;
    syncTocDom();
    focusTocBtn();
    setTocHash(id);
  }

  function toggleToc() {
    if (tocItems.length < 3) return;
    tocOpen = !tocOpen;
    syncTocDom();
  }

  /** @param {any} e @param {any} b */
  function closeTocOnOutside(e, b) {
    if (!tocOpen) return;
    if (b && (b.dataset.tocToggle || b.dataset.toc)) return;
    const wrap = $('#tocwrap');
    if (e && e.target && wrap && typeof wrap.contains === 'function' && wrap.contains(e.target)) return;
    tocOpen = false;
    tocFocusReturn = false;
    syncTocDom();
  }

  /** @param {import('../protocol.ts').FileResponse} f */
  B.fileHtml = f => {
    const body = f.format === 'md' ? B.md(f.body, f.path) : dataBody(f.body, f.format, f.name);
    const title = f.kind === 'knowledge' && f.title ? B.inline(f.title, f.path) : esc(f.kind === 'guide' ? `Hướng dẫn chung của ${f.group}` : fname(f));
    return `<div class="dp ty-${typeOf(f)}"><h1>${title}</h1><p class="path num">${esc(f.path)}, sửa ${esc(B.dm(f.date))}</p>`
      + (f.invalidAt ? `<p class="wait">Không còn đúng từ ${esc(B.dm(f.invalidAt))}</p>` : '')
      + (f.kind === 'knowledge' && f.summary ? `<p class="sum">${B.inline(f.summary, f.path)}</p>` : '')
      + `<div class="md">${body}</div>${f.truncated ? '<p class="none">File dài, đã cắt bớt.</p>' : ''}</div>`;
  };

  /** @param {import('../protocol.ts').FileResponse} f */
  B.rawHtml = f => {
    const segs = f.raw ? f.raw.match(/[^\n]*\n|[^\n]+$/g) || [] : [];
    const rows = segs.map((seg, i) => `<div class="rl"><span class="rn" aria-hidden="true">${i + 1}</span><span class="rt">${esc(seg).replace(/\r/g, '&#13;')}</span></div>`).join('');
    const trail = f.raw && f.raw.endsWith('\n') ? `<span class="trail">${f.raw.endsWith('\r\n') ? '&#13;\n' : '\n'}</span>` : '';
    return `<div class="dp raw"><div class="rawv">${rows}${trail}</div>${f.rawTruncated ? '<p class="none">File dài, đã cắt bớt.</p>' : ''}</div>`;
  };

  B.historyState = () => ({ history: [...history], index, canBack: index > 0, canForward: index >= 0 && index < history.length - 1 });

  B.render = () => {
    const active = /** @type {any} */ (document.activeElement);
    const focusSel = focusIdentityOf(active);
    const nothingFocused = !active || active === document.body || active === document.documentElement;
    const restore = () => {
      if (restoreFocus(focusSel)) return;
      if (focusSel || nothingFocused) focusMain();
    };
    const back = /** @type {HTMLButtonElement | null} */ (document.querySelector('[data-nav="back"]'));
    const fwd = /** @type {HTMLButtonElement | null} */ (document.querySelector('[data-nav="forward"]'));
    if (back) back.disabled = !(index > 0);
    if (fwd) fwd.disabled = !(index >= 0 && index < history.length - 1);
    const label = $('#rlabel');
    B.renderThemeMenu();
    const rmode = $('#rmode');
    if (rmode) rmode.hidden = !(current && !currentLearn);
    const docBtn = /** @type {HTMLElement | null} */ (document.querySelector('[data-rmode="doc"]'));
    const rawBtn = /** @type {HTMLElement | null} */ (document.querySelector('[data-rmode="raw"]'));
    if (docBtn) docBtn.setAttribute('aria-pressed', String(mode === 'doc'));
    if (rawBtn) rawBtn.setAttribute('aria-pressed', String(mode === 'raw'));
    const main = $('#rmain');
    if (currentLearn) {
      if (label) label.textContent = currentLearn.mode === 'day' ? `Học / ${dmy(currentLearn.key)}` : `Học / ${currentLearn.key}`;
      if (main) {
        const shouldResetFilter = resetDayFilter;
        resetDayFilter = false;
        main.innerHTML = currentLearn.mode === 'day'
          ? B.learnDayHtml(currentLearn.data, { expanded: expandedSet, busy: learnBusy, resetFilter: shouldResetFilter })
          : B.learnFileHtml(currentLearn.data, {
            expanded: expandedSet,
            busy: learnBusy,
            status: fileStatus,
            q: fileQ,
            openMonths,
            expandedCommits,
          });
      }
      document.title = currentLearn.mode === 'day' ? `Học ${dmy(currentLearn.key)} | Bank` : `${currentLearn.key} | Học | Bank`;
      tocOpen = false;
      tocItems = [];
      tocActiveId = '';
      tocJumpId = '';
      tocScrollTop = 0;
      tocFocusReturn = false;
      tocContext = '';
      syncTocDom();
      restore();
      return;
    }
    if (label) label.textContent = current ? `Bank / ${current.kind === 'me' ? 'Hồ sơ' : gLabel(current.group || '')} / ${fileBase(current.path)}` : 'Bank';
    if (main) main.innerHTML = current ? (mode === 'raw' ? B.rawHtml(current) : B.fileHtml(current)) : '<p class="rempty">Chọn một file ở thanh Bank bên phải để đọc.</p>';
    tocOpen = false;
    const nextContext = current && mode === 'doc' && current.format === 'md' ? current.path : '';
    if (nextContext !== tocContext) {
      tocContext = nextContext;
      tocJumpId = '';
      tocScrollTop = 0;
      tocFocusReturn = false;
    }
    tocItems = current && mode === 'doc' && current.format === 'md' ? tocItemsOf(current.body) : [];
    tocActiveId = tocItems.length ? tocItems[0].id : '';
    syncTocDom();
    updateTocActiveOnScroll();
    document.title = current ? `${fname(current)} | Bank` : 'Bank';
    restore();
  };

  /** @param {string} entry @param {boolean} push */
  function pushEntry(entry, push) {
    if (!push) return;
    if (index < 0 || history[index] !== entry) {
      history = history.slice(0, index + 1);
      history.push(entry);
      index = history.length - 1;
    }
  }

  /** @param {string} path @param {{ push?: boolean, restoring?: boolean, scroll?: number }} [opts] */
  async function loadFile(path, opts = {}) {
    const { push = true, restoring = false, scroll = 0 } = opts;
    clearTimeout(lqTimer);
    lqTimer = 0;
    lqComposing = false;
    const id = ++reqId;
    fileLoading = false;
    fileOpening = false;
    fileReq += 1;
    fileStatus = loadedStatus;
    fileQ = loadedQ;
    try {
      const f = /** @type {import('../protocol.ts').FileResponse} */ (await B.request('file', { path }));
      if (id !== reqId) return false;
      current = f;
      currentLearn = null;
      fileOffset = 0;
      tocJumpId = '';
      tocFocusReturn = false;
      pushEntry(path, push);
      B.clearFail();
      persist();
      B.render();
      restoreScroll(scroll);
      focusMainWhenOutside();
      return true;
    } catch (e) {
      if (id !== reqId) return false;
      fileStatus = loadedStatus;
      fileQ = loadedQ;
      if (restoring && typeof e === 'object' && e !== null && 'code' in e && e.code === 'invalid_params') {
        history = history.filter(p => p !== path);
        index = Math.min(index, history.length - 1);
        current = null;
        currentLearn = null;
        persist();
        B.render();
        return false;
      }
      B.fail(e);
      B.render();
      return false;
    }
  }

  /** @param {import('../protocol.ts').LearnFileResponse | null | undefined} data */
  const fileLinesCount = data => (data && Array.isArray(data.lines) ? data.lines.length : 0);

  /** @param {import('../protocol.ts').LearnFileResponse} data */
  function newestMonthsOf(data) {
    const lines = data && Array.isArray(data.lines) ? data.lines : [];
    const firstDay = lines.length && lines[0] ? String(lines[0].day || '') : '';
    const month = B.learnMonthOf(firstDay);
    return new Set(month ? [month] : []);
  }

  /** @param {string} day @param {number} number */
  function highlightJump(day, number) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return;
    const node = /** @type {any} */ (main.querySelector(`[data-learn-key="${day}#${number}"]`));
    if (!node) return;
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
    if (node.classList && typeof node.classList.add === 'function') {
      node.classList.add('jump-hi');
      clearTimeout(jumpTimer);
      jumpTimer = window.setTimeout(() => { node.classList.remove('jump-hi'); }, 1600);
    }
  }

  /** @param {'day'|'file'} mode @param {string} key @param {{ push?: boolean, restoring?: boolean, scroll?: number, keepExpanded?: boolean, number?: number }} [opts] */
  async function loadLearn(mode, key, opts = {}) {
    const { push = true, restoring = false, scroll = 0, keepExpanded = false, number } = opts;
    clearTimeout(lqTimer);
    lqTimer = 0;
    lqComposing = false;
    const id = ++reqId;
    fileLoading = true;
    fileOpening = true;
    fileReq += 1;
    fileStatus = loadedStatus;
    fileQ = loadedQ;
    const entry = encodeLearn(mode, key);
    const reqStatus = /** @type {import('../protocol.ts').LearnFileStatus} */ ('accepted');
    const reqQ = '';
    if (mode === 'file') {
      expandedCommits = new Set();
      openMonths = new Set();
    }
    try {
      const data = /** @type {import('../protocol.ts').LearnDayResponse | import('../protocol.ts').LearnFileResponse} */ (mode === 'day'
        ? await B.request('learnDay', { day: key })
        : await B.request('learnFile', { target: key, status: reqStatus, q: reqQ, offset: 0, limit: FILE_LIMIT, nextLimit: MORE_LIMIT, gitOffset: 0, gitLimit: GIT_LIMIT }));
      if (id !== reqId) return false;
      current = null;
      currentLearn = { mode, key, data };
      if (!keepExpanded) expandedSet = new Set();
      const jumpNum = mode === 'day' && typeof number === 'number' && number > 0 ? number : 0;
      if (jumpNum) {
        expandedSet.add(`${key}#${jumpNum}`);
        resetDayFilter = true;
      }
      if (mode === 'file') {
        fileStatus = reqStatus;
        fileQ = reqQ;
        loadedStatus = reqStatus;
        loadedQ = reqQ;
        openMonths = newestMonthsOf(/** @type {import('../protocol.ts').LearnFileResponse} */ (data));
        fileOffset = fileLinesCount(/** @type {import('../protocol.ts').LearnFileResponse} */ (data));
      }
      pushEntry(entry, push);
      B.clearFail();
      persist();
      B.render();
      restoreScroll(scroll);
      if (jumpNum) highlightJump(key, jumpNum);
      focusMainWhenOutside();
      return true;
    } catch (e) {
      if (id !== reqId) return false;
      fileStatus = loadedStatus;
      fileQ = loadedQ;
      if (restoring && typeof e === 'object' && e !== null && 'code' in e && e.code === 'invalid_params') {
        history = history.filter(p => p !== entry);
        index = Math.min(index, history.length - 1);
        currentLearn = null;
        persist();
        B.render();
        return false;
      }
      B.fail(e);
      B.render();
      return false;
    } finally {
      if (id === reqId) {
        fileLoading = false;
        fileOpening = false;
      }
    }
  }

  /** @param {string} entry @param {{ push?: boolean, restoring?: boolean, scroll?: number }} [opts] */
  function loadEntry(entry, opts) {
    const parsed = parseHistEntry(entry);
    return parsed.kind === 'learn'
      ? loadLearn(parsed.mode, parsed.key, opts)
      : loadFile(parsed.path, opts);
  }

  /** @param {string} entry */
  function syncSidebar(entry) {
    const parsed = parseHistEntry(entry);
    if (parsed.kind === 'learn') {
      B.request('openLearn', { mode: parsed.mode, key: parsed.key, notifyOnly: true }).catch(() => {});
    } else {
      B.request('openFile', { path: parsed.path, notifyOnly: true }).catch(() => {});
    }
  }

  /** @param {string} path */
  B.openFile = path => loadFile(path, { push: true, scroll: 0 });
  /** @param {'day'|'file'} mode @param {string} key @param {{ push?: boolean, scroll?: number, number?: number }} [opts] */
  B.openLearn = (mode, key, opts = {}) => loadLearn(mode, key, { push: true, scroll: 0, ...opts });

  B.goBack = async () => {
    if (index <= 0) return false;
    const prev = index;
    index -= 1;
    const entry = history[index];
    const pending = loadEntry(entry, { push: false, restoring: true, scroll: 0 });
    const nav = reqId;
    const ok = await pending;
    if (ok) {
      syncSidebar(entry);
      return true;
    }
    if (nav === reqId && history[index] === entry) {
      index = prev;
      persist();
      B.render();
    }
    return false;
  };

  B.goForward = async () => {
    if (index < 0 || index >= history.length - 1) return false;
    const prev = index;
    index += 1;
    const entry = history[index];
    const pending = loadEntry(entry, { push: false, restoring: true, scroll: 0 });
    const nav = reqId;
    const ok = await pending;
    if (ok) {
      syncSidebar(entry);
      return true;
    }
    if (nav === reqId && history[index] === entry) {
      index = prev;
      persist();
      B.render();
    }
    return false;
  };

  /** @param {string} day @param {number} number @param {'accepted'|'rejected'} status */
  function focusAfterDecision(day, number, status) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return;
    if (focusNode(main.querySelector(`button[data-learn-decide="${status}"][data-day="${day}"][data-num="${number}"]`))) return;
    const buttons = typeof main.querySelectorAll === 'function'
      ? /** @type {any[]} */ (Array.from(main.querySelectorAll('button[data-learn-decide]'))).filter(/** @param {any} b */ b => b && b.dataset)
      : [];
    if (buttons.length) {
      const next = buttons.find(/** @param {any} b */ b => Number(b.dataset.num) > number) || buttons[0];
      const same = buttons.find(/** @param {any} b */ b => b.dataset.num === next.dataset.num && b.dataset.learnDecide === status);
      if (focusNode(same || next)) return;
    }
    if (focusNode(main.querySelector('[data-learn-filter][aria-pressed="true"]'))) return;
    focusMain();
  }

  /** @param {string} day */
  function focusAfterApply(day) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return;
    if (focusNode(main.querySelector(`[data-learn-recs="${day}"]`))) return;
    if (focusNode(main.querySelector('[data-learn-filter][aria-pressed="true"]'))) return;
    focusMain();
  }

  /** @param {string} day @param {number} number @param {'accepted'|'rejected'} status */
  async function handleDecide(day, number, status) {
    if (learnBusy) return;
    const keepScroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    const nav = reqId;
    let loadedNav = nav;
    learnBusy = true;
    B.render();
    try {
      const res = /** @type {import('../protocol.ts').LearnDecideResponse} */ (await B.request('learnDecide', { day, number, status }));
      if (reqId === nav) {
        const pending = loadLearn('day', day, { push: false, keepExpanded: true, scroll: keepScroll });
        loadedNav = reqId;
        await pending;
      }
      if (res && res.ok) B.toast(status === 'accepted' ? `Đã nhận #${number}` : `Đã bỏ #${number}`);
      else B.fail(new Error((res && /** @type {{ message?: string }} */ (res).message) || 'Không thể lưu quyết định'));
    } catch (e) {
      B.fail(e);
    } finally {
      learnBusy = false;
      if (reqId === loadedNav) {
        B.render();
        restoreScroll(keepScroll);
        focusAfterDecision(day, number, status);
      } else {
        enableLearnControls();
      }
    }
  }

  /** @param {string} day */
  function shownRecNumbers(day) {
    if (!currentLearn || currentLearn.mode !== 'day' || currentLearn.key !== day) return [];
    return B.learnVisibleRecs(currentLearn.data).numbers;
  }

  /** @param {string} day */
  async function handleApplyRecs(day) {
    if (learnBusy) return;
    const keepScroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    const nav = reqId;
    let loadedNav = nav;
    learnBusy = true;
    B.render();
    try {
      const res = /** @type {import('../protocol.ts').LearnApplyRecsResponse} */ (await B.request('learnApplyRecs', { day, numbers: shownRecNumbers(day) }));
      if (reqId === nav) {
        const pending = loadLearn('day', day, { push: false, keepExpanded: true, scroll: keepScroll });
        loadedNav = reqId;
        await pending;
      }
      const applied = Array.isArray(res && res.applied) ? res.applied.length : 0;
      const errs = Array.isArray(res && res.errors) ? res.errors : [];
      if (errs.length) B.fail(new Error(`${errs.length} dòng lỗi: ${errs.map((/** @type {import('../protocol.ts').LearnApplyError} */ x) => `#${x.number}`).join(', ')}`));
      else B.toast(`Đã áp dụng ${applied} gợi ý`);
    } catch (e) {
      B.fail(e);
    } finally {
      learnBusy = false;
      if (reqId === loadedNav) {
        B.render();
        restoreScroll(keepScroll);
        focusAfterApply(day);
      } else {
        enableLearnControls();
      }
    }
  }

  /** @param {number} [caret] */
  function focusSearchInput(caret) {
    const inp = /** @type {any} */ ($('#lq'));
    if (!inp || typeof inp.focus !== 'function') return;
    inp.focus();
    if (typeof inp.setSelectionRange === 'function') {
      const pos = typeof caret === 'number' ? caret : String(inp.value || '').length;
      try { inp.setSelectionRange(pos, pos); } catch { /* fake DOM */ }
    }
  }

  /** @param {string} status */
  async function handleFileStatus(status) {
    if (fileOpening) return;
    if (!currentLearn || currentLearn.mode !== 'file') return;
    /** @type {import('../protocol.ts').LearnFileStatus} */
    const next = status === 'all' || status === 'accepted' || status === 'rejected' || status === 'waiting' ? status : 'accepted';
    if (next === fileStatus) return;
    clearTimeout(lqTimer);
    lqTimer = 0;
    fileStatus = next;
    await reloadFile();
  }

  /** @param {{ nav: number, fileReq: number, learn: typeof currentLearn, status: import('../protocol.ts').LearnFileStatus, q: string }} ctx @param {string} target */
  const sameFileQuery = (ctx, target) => ctx.nav === reqId && ctx.fileReq === fileReq
    && ctx.learn === currentLearn && ctx.status === fileStatus && ctx.q === fileQ
    && !!currentLearn && currentLearn.mode === 'file' && currentLearn.key === target;
  /** @param {{ status: import('../protocol.ts').LearnFileStatus, q: string }} ctx */
  const matchesLoadedQuery = ctx => ctx.status === loadedStatus && ctx.q === loadedQ;

  const BUSY_CONTROLS = ['button[data-learn-more]', 'button[data-learn-more-commits]', 'button[data-learn-decide]', 'button[data-learn-recs]'];

  function enableLearnControls() {
    const main = $('#rmain');
    if (!main || typeof main.querySelectorAll !== 'function') return;
    for (const selector of BUSY_CONTROLS) {
      for (const control of main.querySelectorAll(selector)) {
        if (!control || !control.disabled) continue;
        control.disabled = false;
        if (typeof control.removeAttribute === 'function') control.removeAttribute('disabled');
      }
    }
  }

  /** @param {import('../protocol.ts').LearnFileResponse} data */
  function updateFileResultsInPlace(data) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return false;
    const box = main.querySelector('#lq-results');
    if (!box) return false;
    box.innerHTML = B.learnFileResultsHtml(data, {
      expanded: expandedSet,
      busy: learnBusy,
      q: fileQ,
      openMonths,
    });
    const counts = data.statusCounts;
    if (counts && typeof main.querySelectorAll === 'function') {
      const labels = { all: 'Tất cả', accepted: 'Đã nhận', rejected: 'Đã bỏ', waiting: 'Chờ duyệt' };
      for (const chip of main.querySelectorAll('[data-learn-status]')) {
        const key = chip && chip.dataset ? chip.dataset.learnStatus : '';
        if (key in labels) {
          chip.setAttribute('aria-pressed', String(fileStatus === key));
          chip.textContent = `${labels[/** @type {keyof typeof labels} */ (key)]} (${counts[/** @type {keyof typeof labels} */ (key)] ?? 0})`;
        }
      }
    }
    const headerCount = main.querySelector('[data-learn-total]');
    if (headerCount) headerCount.textContent = `${data.total || 0} đề xuất`;
    return true;
  }

  /** @param {{ focusSearch?: boolean, caret?: number, resultsOnly?: boolean }} [opts] */
  async function reloadFile(opts = {}) {
    if (!currentLearn || currentLearn.mode !== 'file') return;
    const target = currentLearn.key;
    const id = ++fileReq;
    const ctx = { nav: reqId, fileReq: id, learn: currentLearn, status: fileStatus, q: fileQ };
    const keepScroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    const curData = currentLearn.data || {};
    const curHistory = Array.isArray(curData.history) ? curData.history : [];
    const gitLimit = Math.min(100, Math.max(GIT_LIMIT, curHistory.length));
    fileLoading = true;
    try {
      /** @type {import('../protocol.ts').LearnFileResponse | null} */
      let next = null;
      let failed = false;
      /** @type {unknown} */
      let error = null;
      try {
        next = /** @type {import('../protocol.ts').LearnFileResponse} */ (await B.request('learnFile', {
          target,
          status: fileStatus,
          q: fileQ,
          offset: 0,
          limit: FILE_LIMIT,
          nextLimit: MORE_LIMIT,
          gitOffset: 0,
          gitLimit,
        }));
      } catch (e) {
        failed = true;
        error = e;
      }
      if (!sameFileQuery(ctx, target)) return;
      if (failed) {
        B.fail(error);
        fileStatus = loadedStatus;
        fileQ = loadedQ;
      } else if (next) {
        currentLearn.data = next;
        fileOffset = fileLinesCount(next);
        openMonths = newestMonthsOf(next);
        loadedStatus = ctx.status;
        loadedQ = ctx.q;
        B.clearFail();
        if (opts.resultsOnly && updateFileResultsInPlace(next)) {
          restoreScroll(keepScroll);
          return;
        }
      }
      B.render();
      restoreScroll(keepScroll);
      if (opts.focusSearch) {
        const caret = typeof opts.caret === 'number' ? Math.min(opts.caret, fileQ.length) : undefined;
        focusSearchInput(caret);
      }
    } finally {
      if (id === fileReq) fileLoading = false;
    }
  }

  /** @param {any[]} appended */
  function focusAfterMoreLines(appended) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return;
    if (currentLearn && focusNode(main.querySelector(`button[data-learn-more="${currentLearn.key}"]`))) return;
    for (const p of appended) {
      if (!p || !p.day || typeof p.number !== 'number') continue;
      const key = `${p.day}#${p.number}`;
      if (focusNode(main.querySelector(`button[data-learn-toggle="${key}"]`))) return;
      if (focusNode(main.querySelector(`button[data-learn-open-day="${p.day}"]`))) return;
    }
    focusMain();
  }

  /** @param {any[]} appended */
  function focusAfterMoreCommits(appended) {
    const main = $('#rmain');
    if (!main || typeof main.querySelector !== 'function') return;
    if (currentLearn && focusNode(main.querySelector(`button[data-learn-more-commits="${currentLearn.key}"]`))) return;
    for (const c of appended) {
      if (!c || typeof c.sha !== 'string' || !c.sha || c.root || c.countsOnly) continue;
      if (focusNode(main.querySelector(`button[data-learn-commit="${c.sha}"]`))) return;
    }
    focusMain();
  }

  /** @param {string} target */
  async function handleMoreLines(target) {
    if (learnBusy || fileLoading || !currentLearn || currentLearn.mode !== 'file' || currentLearn.key !== target) return;
    if (!matchesLoadedQuery({ status: fileStatus, q: fileQ })) return;
    const ctx = { nav: reqId, fileReq, learn: currentLearn, status: fileStatus, q: fileQ };
    learnBusy = true;
    B.render();
    const keepScroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    /** @type {any[]} */
    let appended = [];
    try {
      const curData = currentLearn.data || {};
      const offset = fileOffset;
      const curHistory = Array.isArray(curData.history) ? curData.history : [];
      const gitLimit = Math.min(100, Math.max(GIT_LIMIT, curHistory.length));
      const next = /** @type {import('../protocol.ts').LearnFileResponse} */ (await B.request('learnFile', {
        target,
        status: fileStatus,
        q: fileQ,
        offset,
        limit: MORE_LIMIT,
        nextLimit: MORE_LIMIT,
        gitOffset: 0,
        gitLimit,
      }));
      if (!sameFileQuery(ctx, target) || !matchesLoadedQuery(ctx)) return;
      const curLines = /** @type {import('../protocol.ts').LearnLine[]} */ (Array.isArray(curData.lines) ? curData.lines : []);
      const seenRows = new Set(curLines.map(p => `${p.day}#${p.number}`));
      for (const p of next.lines || []) {
        const key = `${p.day}#${p.number}`;
        if (seenRows.has(key)) continue;
        seenRows.add(key);
        appended.push(p);
      }
      fileOffset = offset + fileLinesCount(next);
      currentLearn.data = {
        ...curData,
        ...next,
        lines: [...curLines, ...appended],
        history: curHistory.length ? curHistory : (next.history || []),
        historyHasMore: curHistory.length ? !!curData.historyHasMore : !!next.historyHasMore,
      };
      for (const p of appended) {
        const month = B.learnMonthOf(p && p.day);
        if (month) openMonths.add(month);
      }
      B.clearFail();
    } catch (e) {
      if (!sameFileQuery(ctx, target) || !matchesLoadedQuery(ctx)) return;
      B.fail(e);
    } finally {
      learnBusy = false;
      if (sameFileQuery(ctx, target) && matchesLoadedQuery(ctx)) {
        B.render();
        restoreScroll(keepScroll);
        focusAfterMoreLines(appended);
      } else {
        enableLearnControls();
      }
    }
  }

  /** @param {string} target */
  async function handleMoreCommits(target) {
    if (learnBusy || fileLoading || !currentLearn || currentLearn.mode !== 'file' || currentLearn.key !== target) return;
    if (!matchesLoadedQuery({ status: fileStatus, q: fileQ })) return;
    const ctx = { nav: reqId, fileReq, learn: currentLearn, status: fileStatus, q: fileQ };
    learnBusy = true;
    B.render();
    const keepScroll = ($('#rmain') && $('#rmain').scrollTop) || 0;
    /** @type {any[]} */
    let appended = [];
    try {
      const curData = currentLearn.data || {};
      const curHistory = Array.isArray(curData.history) ? curData.history : [];
      const next = /** @type {import('../protocol.ts').LearnFileResponse} */ (await B.request('learnFile', {
        target,
        status: fileStatus,
        q: fileQ,
        offset: 0,
        limit: 1,
        nextLimit: MORE_LIMIT,
        gitOffset: curHistory.length,
        gitLimit: GIT_LIMIT,
      }));
      if (!sameFileQuery(ctx, target) || !matchesLoadedQuery(ctx)) return;
      appended = Array.isArray(next.history) ? next.history : [];
      currentLearn.data = {
        ...curData,
        history: [...curHistory, ...appended],
        historyHasMore: !!next.historyHasMore,
      };
      B.clearFail();
    } catch (e) {
      if (!sameFileQuery(ctx, target) || !matchesLoadedQuery(ctx)) return;
      B.fail(e);
    } finally {
      learnBusy = false;
      if (sameFileQuery(ctx, target) && matchesLoadedQuery(ctx)) {
        B.render();
        restoreScroll(keepScroll);
        focusAfterMoreCommits(appended);
      } else {
        enableLearnControls();
      }
    }
  }

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('button,a[href]');
    if (!b || !(b.dataset.tocToggle || b.dataset.toc)) tocFocusReturn = false;
    if (!b) {
      closeTocOnOutside(e, null);
      return;
    }
    if (b.dataset.nav === 'back') B.goBack();
    else if (b.dataset.nav === 'forward') B.goForward();
    else if (b.dataset.learnDecide) handleDecide(b.dataset.day, Number(b.dataset.num), b.dataset.learnDecide);
    else if (b.dataset.learnRecs) handleApplyRecs(b.dataset.learnRecs);
    else if (b.dataset.learnToggle) {
      const key = b.dataset.learnToggle;
      if (expandedSet.has(key)) expandedSet.delete(key); else expandedSet.add(key);
      B.render();
    } else if (b.dataset.learnCommit) {
      const sha = b.dataset.learnCommit;
      if (expandedCommits.has(sha)) expandedCommits.delete(sha); else expandedCommits.add(sha);
      B.render();
    } else if (b.dataset.learnMonth) {
      const month = b.dataset.learnMonth;
      if (openMonths.has(month)) openMonths.delete(month); else openMonths.add(month);
      B.render();
    } else if (b.dataset.learnStatus) handleFileStatus(b.dataset.learnStatus);
    else if (b.dataset.learnOpenDay) {
      const key = b.dataset.learnOpenDay;
      B.openLearn('day', key).then((/** @type {boolean} */ ok) => { if (ok) syncSidebar(encodeLearn('day', key)); });
    }
    else if (b.dataset.learnMore) handleMoreLines(b.dataset.learnMore);
    else if (b.dataset.learnMoreCommits) handleMoreCommits(b.dataset.learnMoreCommits);
    else if (b.dataset.rmode) {
      mode = b.dataset.rmode === 'raw' ? 'raw' : 'doc';
      B.render();
    } else if (b.dataset.tocToggle) {
      toggleToc();
    } else if (b.dataset.toc) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      jumpToToc(b.dataset.toc);
    } else if (b.dataset.copyCode) {
      B.copyCode(b);
    } else if (b.dataset.f) {
      const path = b.dataset.f;
      B.openFile(path).then((/** @type {boolean} */ ok) => { if (ok) syncSidebar(path); });
    }
    else if (b.matches('a[href^="http"]')) {
      if (B.bridge && B.bridge.shell) { e.preventDefault(); B.bridge.shell.openExternal(b.href).catch(() => {}); }
    }
    closeTocOnOutside(e, b);
  });

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (!e || e.key !== 'Escape' || !tocOpen) return;
    tocOpen = false;
    tocFocusReturn = true;
    syncTocDom();
    focusTocBtn();
  });

  /** @param {any} target */
  function scheduleFileSearch(target) {
    if (fileOpening) return;
    fileQ = String(target.value ?? '');
    const caret = typeof target.selectionStart === 'number' ? target.selectionStart : fileQ.length;
    clearTimeout(lqTimer);
    if (lqComposing) return;
    lqTimer = window.setTimeout(() => {
      lqTimer = 0;
      reloadFile({ focusSearch: true, caret, resultsOnly: true });
    }, LQ_DEBOUNCE_MS);
  }

  document.addEventListener('compositionstart', (/** @type {any} */ e) => {
    if (!e || !e.target || e.target.id !== 'lq') return;
    lqComposing = true;
    clearTimeout(lqTimer);
    lqTimer = 0;
  });

  document.addEventListener('compositionend', (/** @type {any} */ e) => {
    if (!e || !e.target || e.target.id !== 'lq') return;
    lqComposing = false;
    scheduleFileSearch(e.target);
  });

  document.addEventListener('input', (/** @type {any} */ e) => {
    if (!e || !e.target || e.target.id !== 'lq') return;
    scheduleFileSearch(e.target);
  });

  const rmain = $('#rmain');
  if (rmain && typeof rmain.addEventListener === 'function') {
    rmain.addEventListener('scroll', () => {
      persist(true);
      noteTocScroll(rmain);
      updateTocActiveOnScroll();
    }, { passive: true });
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('hashchange', syncTocFromHash);
  }

  if (B.bridge && B.bridge.plugin && typeof B.bridge.plugin.on === 'function') {
    B.bridge.plugin.on('bank.open', (/** @type {import('../protocol.ts').BankOpenEvent} */ payload) => {
      if (payload && typeof payload.path === 'string') {
        if (typeof payload.id === 'string' && payload.id) seenId = payload.id;
        if (current && !currentLearn && current.path === payload.path) return;
        B.openFile(payload.path);
      }
    });
    B.bridge.plugin.on('bank.learn', (/** @type {import('../protocol.ts').BankLearnEvent} */ payload) => {
      if (payload && (payload.mode === 'day' || payload.mode === 'file') && typeof payload.key === 'string') {
        if (typeof payload.id === 'string' && payload.id) seenId = payload.id;
        if (payload.notifyOnly === true) return;
        const num = typeof payload.number === 'number' && payload.number > 0 ? payload.number : undefined;
        if (payload.mode === 'file' && currentLearn && currentLearn.mode === 'file' && currentLearn.key === payload.key && num === undefined) return;
        B.openLearn(payload.mode, payload.key, num !== undefined ? { number: num } : {});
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
    const filesRes = /** @type {import('../protocol.ts').FilesView | null} */ (await B.request('files', {}).catch(() => null));
    if (filesRes && Array.isArray(filesRes.files)) files = filesRes.files;

    const view = /** @type {import('../protocol.ts').CurrentViewResponse} */ (await B.request('currentView', {}).catch(() => null));
    if (view && view.kind === 'learn' && (view.mode === 'day' || view.mode === 'file') && typeof view.key === 'string') {
      const viewId = typeof view.id === 'string' ? view.id : '';
      if (viewId && viewId !== seenId) {
        seenId = viewId;
        const num = typeof view.number === 'number' && view.number > 0 ? view.number : undefined;
        const ok = await loadLearn(view.mode, view.key, { push: true, restoring: false, scroll: 0, ...(num !== undefined ? { number: num } : {}) });
        if (!ok) B.render();
        return;
      }
    }

    const cur = /** @type {import('../protocol.ts').CurrentFileResponse | null} */ (await B.request('currentFile', {}).catch(() => null));
    const curPath = cur && typeof cur.path === 'string' ? cur.path : '';
    const curId = cur && typeof cur.id === 'string' ? cur.id : '';
    const hasNewRequest = Boolean(curPath && curId && curId !== seenId);
    if (hasNewRequest) {
      seenId = curId;
      const ok = await loadFile(curPath, { push: true, restoring: false, scroll: 0 });
      if (!ok) B.render();
    } else if (savedPath) {
      const ok = await loadEntry(savedPath, { push: index < 0, restoring: true, scroll: savedScroll });
      if (!ok) B.render();
    } else if (curPath && !curId) {
      const ok = await loadFile(curPath, { push: true, restoring: false, scroll: 0 });
      if (!ok) B.render();
    } else {
      B.render();
    }
  });
})();
