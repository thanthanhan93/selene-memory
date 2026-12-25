(() => {
  const B = /** @type {any} */ (window).Bank;
  const { $, esc } = B;
  const GLOBAL = 'global';
  const MAX_SHOWN = 60;
  const RETRY_MS = 5000;
  const DEFAULTS = { group: '', q: '', open: /** @type {string[]} */ ([]), current: '', scroll: 0 };

  const store = B.stateStore('state:sidebar', DEFAULTS);
  const openSet = new Set();
  let files = /** @type {any[]} */ ([]);
  let results = /** @type {any} */ (null);
  let rev = '', lastQ = '', group = '', q = '', current = '', pollMs = 0, timer = 0, busy = false, restoredScroll = false;

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {any} f */
  const fname = f => (f.kind === 'guide' ? 'Hướng dẫn chung' : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : f.name === 'overview' ? 'Tổng quan' : pretty(f.name));
  /** @param {any} f */
  const summ = f => (f.kind === 'guide' ? 'Agent đọc file này khi bắt đầu' : f.kind === 'gfile' ? ({ inbox: 'Lời bạn dặn, chờ lượt học tới', group: 'Nhóm này gồm những gì' }[/** @type {'inbox' | 'group'} */ (f.name)] || 'File đi kèm') : f.summary || '');
  /** @param {any} a @param {any} b */
  const byName = (a, b) => fname(a).localeCompare(fname(b));
  /** @param {any} a @param {any} b */
  const byKn = (a, b) => Number(b.name === 'overview') - Number(a.name === 'overview') || byName(a, b);
  /** @param {any} f */
  const curAttr = f => (current && current === f.path ? ' aria-current="true"' : '');

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => store.save({ group, q, open: [...openSet], current, scroll: ($('#slist') && $('#slist').scrollTop) || 0 }, debounce);

  /** Single-pass grouping so large banks redraw in O(n). @param {any[]} list */
  function buildTree(list) {
    /** @type {Map<string, { guides: any[], howtos: any[], gfiles: any[], knowledgeByRepo: Map<string, any[]> }>} */
    const groups = new Map();
    /** @type {any[]} */
    const globals = [];
    const ensure = (/** @type {string} */ g) => {
      let node = groups.get(g);
      if (!node) { node = { guides: [], howtos: [], gfiles: [], knowledgeByRepo: new Map() }; groups.set(g, node); }
      return node;
    };
    for (const f of list) {
      if (f.kind === 'knowledge') {
        if (f.repo === GLOBAL) { globals.push(f); continue; }
        const g = f.group || '';
        if (!g) { globals.push(f); continue; }
        const node = ensure(g);
        let arr = node.knowledgeByRepo.get(f.repo);
        if (!arr) { arr = []; node.knowledgeByRepo.set(f.repo, arr); }
        arr.push(f);
      } else {
        const node = ensure(f.group || '');
        if (f.kind === 'guide') node.guides.push(f);
        else if (f.kind === 'howto') node.howtos.push(f);
        else node.gfiles.push(f);
      }
    }
    for (const node of groups.values()) {
      node.guides.sort(byName);
      node.howtos.sort(byName);
      node.gfiles.sort(byName);
      for (const arr of node.knowledgeByRepo.values()) arr.sort(byKn);
    }
    globals.sort(byKn);
    return { groups, globals };
  }

  /** @param {any} f */
  const fileRow = f => `<button class="sf" data-f="${esc(f.path)}"${curAttr(f)}><b class="${f.dead ? 'old' : ''}">${esc(fname(f))}</b><time class="num">${esc(B.dm(f.date))}</time>${summ(f) ? `<span>${esc(summ(f))}</span>` : ''}</button>`;

  /** @param {string} key @param {string} label @param {string} cls @param {any[]} list */
  function sectionHtml(key, label, cls, list) {
    if (!list.length) return '';
    const on = openSet.has(key);
    return `<div class="st-sec ${cls}"><button class="st-sh" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="ty">${esc(label)}</span><span class="num">${list.length}</span></button>${on ? `<div class="st-files">${list.map(fileRow).join('')}</div>` : ''}</div>`;
  }

  /** @param {string} g @param {{ guides: any[], howtos: any[], gfiles: any[], knowledgeByRepo: Map<string, any[]> }} node */
  function groupHtml(g, node) {
    const key = `g:${g}`;
    const on = openSet.has(key);
    const knCount = [...node.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const total = node.guides.length + node.howtos.length + node.gfiles.length + knCount;
    const repos = [...node.knowledgeByRepo.keys()].sort();
    const inner = on
      ? `<div class="st-kids">`
        + sectionHtml(`s:${g}:guide`, 'Hướng dẫn', 'ty-g', node.guides)
        + sectionHtml(`s:${g}:howto`, 'Howto', 'ty-h', node.howtos)
        + sectionHtml(`s:${g}:gfile`, 'File khác', 'ty-x', node.gfiles)
        + repos.map(r => sectionHtml(`k:${g}:${r}`, r, 'ty-k', node.knowledgeByRepo.get(r) || [])).join('')
        + `</div>`
      : '';
    return `<div class="st-group"><button class="st-gh" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span>${esc(g || 'Ngoài nhóm')}</span><span class="num">${total}</span></button>${inner}</div>`;
  }

  /** @param {any[]} list @param {number} total */
  function searchHtml(list, total) {
    const shown = list.slice(0, MAX_SHOWN);
    const head = shown.length ? `${total} file khớp${total > MAX_SHOWN ? `, hiện ${shown.length} file đầu` : ''}` : `Không có file nào khớp “${esc(q)}”.`;
    return `<p class="none num">${head}</p>${shown.map(f => `<button class="fi2" data-f="${esc(f.path)}"${curAttr(f)}><b>${esc(fname(f))}</b><span>${esc(f.kind === 'knowledge' ? (f.repo === GLOBAL ? 'Dùng chung' : f.repo) : f.group || 'mọi nhóm')}</span><span>${esc(f.before || '')}${f.hit ? `<mark>${esc(f.hit)}</mark>` : ''}${esc(f.after || '')}</span></button>`).join('')}`;
  }

  function renderFilter() {
    const sel = $('#sg');
    if (!sel) return;
    const { groups, globals } = buildTree(files);
    const names = [...groups.keys()].sort();
    const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, g || 'Ngoài nhóm']), ...(globals.length ? [[GLOBAL, 'Dùng chung']] : [])];
    sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === group ? ' selected' : ''}>${esc(label)}</option>`).join('');
  }

  B.sidebarHtml = () => {
    if (q.trim() && results) return searchHtml(results.results || [], results.total || 0);
    const { groups, globals } = buildTree(files);
    const names = [...groups.keys()].sort();
    const parts = [];
    for (const g of names) {
      if (group && group !== g) continue;
      parts.push(groupHtml(g, /** @type {any} */ (groups.get(g))));
    }
    if ((!group || group === GLOBAL) && globals.length) {
      const key = `g:${GLOBAL}`;
      const on = openSet.has(key);
      parts.push(`<div class="st-group ty-k"><button class="st-gh" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span>Dùng chung</span><span class="num">${globals.length}</span></button>${on ? `<div class="st-kids">${globals.map(fileRow).join('')}</div>` : ''}</div>`);
    }
    return parts.join('') || `<p class="none">${files.length ? 'Chưa có file nào ở đây.' : 'Bank chưa có file nào.'}</p>`;
  };

  B.render = () => {
    const sq = $('#sq');
    if (sq && sq.value !== q) sq.value = q;
    renderFilter();
    B.renderThemeMenu();
    const list = $('#slist');
    if (list) list.innerHTML = B.sidebarHtml();
  };

  /** @param {string} path */
  const selectFile = path => {
    current = path;
    persist();
    B.render();
    if (B.request) B.request('openFile', { path }).catch(B.fail);
  };

  B.setFiles = (/** @type {any[]} */ next) => { files = next; };
  B.setResults = (/** @type {any} */ next) => { results = next; };
  B.getState = () => ({ group, q, open: [...openSet], current, scroll: ($('#slist') && $('#slist').scrollTop) || 0 });

  B.refresh = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const out = await B.request('files', { rev: force ? '' : rev });
      let changed = false;
      if (!out.unchanged) {
        rev = out.rev;
        pollMs = out.pollMs || 0;
        files = out.files || [];
        changed = true;
        if (group && group !== GLOBAL && !files.some(f => f.group === group)) {
          group = '';
          persist();
        }
      }
      const trimmed = q.trim();
      if (!trimmed) {
        if (results) { results = null; changed = true; }
        lastQ = '';
      } else if (force || changed || trimmed !== lastQ) {
        results = await B.request('bankSearch', { q: trimmed });
        lastQ = trimmed;
        changed = true;
      }
      if (changed) {
        B.render();
        if (!restoredScroll) {
          const savedScroll = store.get().scroll;
          if (savedScroll && $('#slist')) $('#slist').scrollTop = savedScroll;
          restoredScroll = true;
        }
      }
      B.clearFail();
    } catch (e) { B.fail(e); } finally { busy = false; }
    schedule();
  };

  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(() => B.refresh(), pollMs || RETRY_MS);
  }

  let typing = 0;
  document.addEventListener('input', (/** @type {any} */ e) => {
    if (e.target.id === 'sq') {
      q = e.target.value;
      persist(true);
      clearTimeout(typing);
      typing = window.setTimeout(() => B.refresh(true), 150);
    }
  });

  document.addEventListener('change', (/** @type {any} */ e) => {
    if (e.target.id === 'sg') {
      group = e.target.value;
      persist();
      B.render();
    }
  });

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (e.key === 'ArrowDown' && e.target.id === 'sq') {
      const first = document.querySelector('#slist button[data-f]');
      if (first) { e.preventDefault(); /** @type {HTMLElement} */ (first).focus(); }
    }
  });

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('[data-f],[data-tw]');
    if (!b) return;
    if (b.dataset.f) selectFile(b.dataset.f);
    else {
      const k = b.dataset.tw;
      if (openSet.has(k)) openSet.delete(k); else openSet.add(k);
      persist();
      B.render();
    }
  });

  const slist = $('#slist');
  if (slist && typeof slist.addEventListener === 'function') {
    slist.addEventListener('scroll', () => persist(true), { passive: true });
  }

  if (B.bridge && B.bridge.plugin && typeof B.bridge.plugin.on === 'function') {
    B.bridge.plugin.on('bank.open', (/** @type {any} */ payload) => {
      if (payload && typeof payload.path === 'string' && payload.path !== current) {
        current = payload.path;
        persist();
        B.render();
      }
    });
  }

  B.bindThemeMenu(() => B.render());

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(([, saved]) => {
    group = typeof saved.group === 'string' ? saved.group : '';
    q = typeof saved.q === 'string' ? saved.q : '';
    current = typeof saved.current === 'string' ? saved.current : '';
    openSet.clear();
    if (Array.isArray(saved.open)) for (const k of saved.open) if (typeof k === 'string') openSet.add(k);
    B.render();
    if (typeof saved.scroll === 'number' && saved.scroll > 0 && $('#slist')) $('#slist').scrollTop = saved.scroll;
    return B.refresh(true);
  });
})();
