(() => {
  const B = /** @type {any} */ (window).Bank;
  const { $, esc } = B;
  const GLOBAL = 'global';
  const MAX_SHOWN = 60;
  const DAY_PAGE = 30;
  const RETRY_MS = 5000;
  const DAY_STATE = { waiting: 'chờ', partly: 'một phần', done: 'xong', empty: 'trống', failed: 'lỗi', unapproved: 'chưa duyệt' };
  const DEFAULTS = {
    tab: 'bank',
    learnMode: 'days',
    group: '',
    q: '',
    open: /** @type {string[]} */ ([]),
    current: '',
    currentLearn: /** @type {{ mode: string, key: string } | null} */ (null),
    scroll: 0,
  };

  const store = B.stateStore('state:sidebar', DEFAULTS);
  const openSet = new Set();
  let files = /** @type {any[]} */ ([]);
  let results = /** @type {any} */ (null);
  let learnData = /** @type {any} */ (null);
  let learnResults = /** @type {any} */ (null);
  let tab = 'bank';
  let learnMode = 'days';
  let learnRev = '';
  let learnDaysShown = DAY_PAGE;
  let currentLearn = /** @type {{ mode: string, key: string } | null} */ (null);
  let rev = '', lastQ = '', lastGroup = '', lastTab = 'bank', group = '', q = '', current = '', pollMs = 0, timer = 0, busy = false, restoredScroll = false;

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {string} g */
  const gLabel = g => (g === GLOBAL ? 'Dùng chung' : g === '' ? 'Ngoài nhóm' : pretty(g));
  /** @param {string} d */
  const dmy = d => (d && d.length >= 10 ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d || '');
  /** @param {any} f */
  const fname = f => (f.kind === 'guide' ? 'Hướng dẫn chung' : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : f.name === 'overview' ? 'Tổng quan' : pretty(f.name));
  /** @param {any} a @param {any} b */
  const byName = (a, b) => fname(a).localeCompare(fname(b));
  /** @param {any} a @param {any} b */
  const byKn = (a, b) => Number(b.name === 'overview') - Number(a.name === 'overview') || byName(a, b);
  /** @param {any} f */
  const curAttr = f => (current && current === f.path ? ' aria-current="true"' : '');
  /** @param {string} mode @param {string} key */
  const curLearnAttr = (mode, key) => (currentLearn && currentLearn.mode === mode && currentLearn.key === key ? ' aria-current="true"' : '');
  /** @param {string} target */
  const groupOfTarget = target => (typeof target === 'string' && target.startsWith('groups/') ? target.split('/')[1] || '' : '');

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => store.save({
    tab,
    learnMode,
    group,
    q,
    open: [...openSet],
    current,
    currentLearn,
    scroll: ($('#slist') && $('#slist').scrollTop) || 0,
  }, debounce);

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
  const fileRow = f => `<button class="nv fr" data-f="${esc(f.path)}"${curAttr(f)} title="${esc(f.path)}"><b><span class="el${f.dead ? ' old' : ''}">${esc(fname(f))}</span><span class="num">${esc(B.dm(f.date))}</span></b></button>`;

  /** @param {string} label @param {string} cls @param {any[]} list */
  function sectionHtml(label, cls, list) {
    if (!list.length) return '';
    return `<div class="${cls}"><div class="tg2 ty">${esc(label)}</div>${list.map(fileRow).join('')}</div>`;
  }

  /** @param {string} g @param {{ guides: any[], howtos: any[], gfiles: any[], knowledgeByRepo: Map<string, any[]> }} node */
  function groupHtml(g, node) {
    const key = `g:${g}`;
    const on = !!group || openSet.has(key);
    const knCount = [...node.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const total = node.guides.length + node.howtos.length + node.gfiles.length + knCount;
    const head = group ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(g))}</span><span class="num">${total}</span></button>`;
    if (!on) return head;
    const repos = [...node.knowledgeByRepo.keys()].sort();
    const kn = repos.map(r => {
      const arr = node.knowledgeByRepo.get(r) || [];
      const rk = `k:${g}:${r}`;
      const ro = openSet.has(rk);
      return `<button class="tg2 rp1" data-tw="${esc(rk)}" aria-expanded="${ro}">${B.car(ro)}<span class="el">${esc(r)}</span><span class="num">${arr.length}</span></button>${ro ? arr.map(fileRow).join('') : ''}`;
    }).join('');
    return `${head}<div class="tgb">`
      + node.guides.map(fileRow).join('')
      + sectionHtml('Howto', 'ty-h', node.howtos)
      + (kn ? `<div class="ty-k"><div class="tg2 ty">Knowledge</div>${kn}</div>` : '')
      + sectionHtml('File khác', 'ty-x', node.gfiles)
      + `</div>`;
  }

  /** @param {any[]} list @param {number} total */
  function searchHtml(list, total) {
    const shown = list.slice(0, MAX_SHOWN);
    const head = shown.length ? `${total} file khớp${total > MAX_SHOWN ? `, hiện ${shown.length} file đầu` : ''}` : `Không có file nào khớp “${esc(q)}”.`;
    return `<p class="none num">${head}</p>${shown.map(f => `<button class="hit" data-f="${esc(f.path)}"${curAttr(f)}><span class="hh1"><b>${esc(fname(f))}</b><span class="soft">${esc(f.kind === 'knowledge' && f.group ? f.repo : gLabel(f.kind === 'knowledge' ? GLOBAL : f.group || ''))}</span></span><span>${esc(f.before || '')}${f.hit ? `<mark>${esc(f.hit)}</mark>` : ''}${esc(f.after || '')}</span></button>`).join('')}`;
  }

  /** @param {any[]} list @param {number} total */
  function learnSearchHtml(list, total) {
    const shown = list.slice(0, MAX_SHOWN);
    const head = shown.length ? `${total} đề xuất khớp${total > MAX_SHOWN ? `, hiện ${shown.length} dòng đầu` : ''}` : `Không có đề xuất nào khớp “${esc(q)}”.`;
    return `<p class="none num">${head}</p>${shown.map(r => {
      const label = r.title || r.target || `#${r.number}`;
      return `<button class="hit" data-learn-day="${esc(r.day)}"${curLearnAttr('day', r.day)}><span class="hh1"><b>${esc(label)}</b><span class="soft num">${esc(dmy(r.day))} #${esc(r.number)}</span></span><span>${esc(r.snippet || '')}</span></button>`;
    }).join('')}`;
  }

  function learnSubToggleHtml() {
    return `<div class="seg lsub" role="group" aria-label="Chế độ xem Học">`
      + `<button data-lmode="days" aria-pressed="${learnMode === 'days'}">Theo ngày</button>`
      + `<button data-lmode="files" aria-pressed="${learnMode === 'files'}">Theo file</button>`
      + `</div>`;
  }

  function learnDaysHtml() {
    if (!learnData || learnData.neverRun) return '<p class="none">Chưa có lần học nào.</p>';
    const allDays = Array.isArray(learnData.days) ? learnData.days : [];
    if (!allDays.length) return '<p class="none">Chưa có lần học nào.</p>';
    const shown = allDays.slice(0, learnDaysShown);
    const remain = allDays.length - shown.length;
    const rows = shown.map((/** @type {any} */ d) => {
      const stateLabel = DAY_STATE[/** @type {'waiting'} */ (d.state)] || d.state || '';
      const hot = d.state === 'waiting' || d.state === 'partly' || d.state === 'unapproved';
      const err = d.state === 'failed';
      const rightLabel = d.count === 0 && d.unapprovedCount > 0 ? `${d.unapprovedCount} chưa duyệt` : `${d.waiting}/${d.count}`;
      return `<button class="nv lr-day${hot ? ' hot' : ''}${err ? ' err' : ''}" data-learn-day="${esc(d.day)}"${curLearnAttr('day', d.day)}>`
        + `<b><span class="el num">${esc(dmy(d.day))}</span><span class="num">${esc(rightLabel)}</span></b>`
        + `<div class="lr-meta"><span class="st">${esc(stateLabel)}</span></div>`
        + `</button>`;
    }).join('');
    return rows + (remain > 0 ? `<button class="more-btn num" data-learn-more-days="1">Xem thêm (${remain})</button>` : '');
  }

  function learnFilesHtml() {
    const allFiles = Array.isArray(learnData && learnData.files) ? learnData.files : [];
    const filtered = group ? allFiles.filter((/** @type {any} */ f) => groupOfTarget(f.target) === group) : allFiles;
    if (!filtered.length) return '<p class="none">Chưa có file nào.</p>';
    return filtered.map((/** @type {any} */ f) => {
      const odd = f.unapproved > 0 ? `<span class="odd num">${esc(f.unapproved)} chưa duyệt</span>` : '';
      return `<button class="nv lr-file" data-learn-file="${esc(f.target)}"${curLearnAttr('file', f.target)} title="${esc(f.target)}">`
        + `<b><span class="el">${esc(f.target)}</span><span class="num">${esc(f.count)}</span></b>`
        + (odd ? `<div class="lr-meta">${odd}</div>` : '')
        + `</button>`;
    }).join('');
  }

  function renderTabs() {
    const btns = document.querySelectorAll('#stab [data-stab]');
    for (const b of btns) {
      b.setAttribute('aria-selected', /** @type {HTMLElement} */ (b).dataset.stab === tab ? 'true' : 'false');
    }
    const bdg = $('#lbdg');
    if (bdg) {
      const waiting = Number(learnData && learnData.totalWaiting) || 0;
      bdg.hidden = waiting <= 0;
      bdg.textContent = waiting > 0 ? String(waiting) : '';
    }
  }

  function renderFilter() {
    const sel = $('#sg');
    if (!sel) return;
    if (tab === 'learn') {
      const hideInDays = learnMode === 'days' && !q.trim();
      sel.hidden = hideInDays;
      const allFiles = Array.isArray(learnData && learnData.files) ? learnData.files : [];
      const names = [...new Set(allFiles.map((/** @type {any} */ f) => groupOfTarget(f.target)).filter(Boolean))].sort();
      const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, gLabel(g)])];
      sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === group ? ' selected' : ''}>${esc(label)}</option>`).join('');
      return;
    }
    sel.hidden = false;
    const { groups, globals } = buildTree(files);
    const names = [...groups.keys()].sort();
    const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, gLabel(g)]), ...(globals.length ? [[GLOBAL, gLabel(GLOBAL)]] : [])];
    sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === group ? ' selected' : ''}>${esc(label)}</option>`).join('');
  }

  B.sidebarHtml = () => {
    if (tab === 'learn') {
      const body = q.trim() && learnResults
        ? learnSearchHtml(learnResults.results || [], learnResults.total || 0)
        : learnMode === 'files' ? learnFilesHtml() : learnDaysHtml();
      return learnSubToggleHtml() + body;
    }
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
      const on = !!group || openSet.has(key);
      const head = group ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(GLOBAL))}</span><span class="num">${globals.length}</span></button>`;
      parts.push(`${head}${on ? `<div class="tgb">${globals.map(fileRow).join('')}</div>` : ''}`);
    }
    return parts.join('') || `<p class="none">${files.length ? 'Chưa có file nào ở đây.' : 'Bank chưa có file nào.'}</p>`;
  };

  B.render = () => {
    renderTabs();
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
    currentLearn = null;
    persist();
    B.render();
    if (B.request) B.request('openFile', { path }).catch(B.fail);
  };

  /** @param {'day'|'file'} mode @param {string} key */
  const selectLearn = (mode, key) => {
    currentLearn = { mode, key };
    current = '';
    persist();
    B.render();
    if (B.request) B.request('openLearn', { mode, key }).catch(B.fail);
  };

  B.setFiles = (/** @type {any[]} */ next) => { files = next; };
  B.setResults = (/** @type {any} */ next) => { results = next; };
  B.setLearnData = (/** @type {any} */ next) => { learnData = next; B.render(); };
  B.setLearnResults = (/** @type {any} */ next) => { learnResults = next; B.render(); };
  B.setTab = (/** @type {string} */ next) => { tab = next === 'learn' ? 'learn' : 'bank'; persist(); B.render(); };
  B.getState = () => ({ tab, learnMode, group, q, open: [...openSet], current, currentLearn, scroll: ($('#slist') && $('#slist').scrollTop) || 0 });

  B.refresh = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const out = await B.request('files', { rev: force ? '' : rev });
      let changed = false;
      if (out && !out.unchanged) {
        rev = out.rev || '';
        pollMs = out.pollMs || 0;
        files = out.files || [];
        changed = true;
        if (tab === 'bank' && group && group !== GLOBAL && !files.some(f => f.group === group)) {
          group = '';
          persist();
        }
      }
      const lOut = await B.request('learnDays', { rev: force ? '' : learnRev }).catch(() => null);
      if (lOut && !lOut.unchanged) {
        learnRev = lOut.rev || '';
        if (lOut.pollMs) pollMs = lOut.pollMs;
        learnData = lOut;
        changed = true;
      }
      const trimmed = q.trim();
      if (!trimmed) {
        if (results) { results = null; changed = true; }
        if (learnResults) { learnResults = null; changed = true; }
        lastQ = '';
        lastGroup = group;
        lastTab = tab;
      } else if (force || changed || trimmed !== lastQ || group !== lastGroup || tab !== lastTab) {
        if (tab === 'learn') {
          learnResults = await B.request('learnSearch', { q: trimmed, group });
        } else {
          results = await B.request('bankSearch', { q: trimmed, group });
        }
        lastQ = trimmed;
        lastGroup = group;
        lastTab = tab;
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
      if (q.trim()) B.refresh(true);
      else B.render();
    }
  });

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (e.key === 'ArrowDown' && e.target.id === 'sq') {
      const first = document.querySelector('#slist button[data-f],#slist button[data-learn-day],#slist button[data-learn-file]');
      if (first) { e.preventDefault(); /** @type {HTMLElement} */ (first).focus(); }
    }
  });

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('[data-stab],[data-lmode],[data-learn-day],[data-learn-file],[data-learn-more-days],[data-f],[data-tw]');
    if (!b) return;
    if (b.dataset.stab) {
      const next = b.dataset.stab === 'learn' ? 'learn' : 'bank';
      if (next !== tab) {
        tab = next;
        persist();
        if (q.trim()) B.refresh(true);
        else B.render();
      }
    } else if (b.dataset.lmode) {
      learnMode = b.dataset.lmode === 'files' ? 'files' : 'days';
      persist();
      B.render();
    } else if (b.dataset.learnMoreDays) {
      learnDaysShown += DAY_PAGE;
      B.render();
    } else if (b.dataset.learnDay) {
      selectLearn('day', b.dataset.learnDay);
    } else if (b.dataset.learnFile) {
      selectLearn('file', b.dataset.learnFile);
    } else if (b.dataset.f) {
      selectFile(b.dataset.f);
    } else if (b.dataset.tw) {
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
        currentLearn = null;
        persist();
        B.render();
      }
    });
    B.bridge.plugin.on('bank.learn', (/** @type {any} */ payload) => {
      if (payload && (payload.mode === 'day' || payload.mode === 'file') && typeof payload.key === 'string') {
        currentLearn = { mode: payload.mode, key: payload.key };
        current = '';
        persist();
        B.render();
      }
    });
  }

  B.bindThemeMenu(() => B.render());

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(([, saved]) => {
    tab = saved.tab === 'learn' ? 'learn' : 'bank';
    learnMode = saved.learnMode === 'files' ? 'files' : 'days';
    group = typeof saved.group === 'string' ? saved.group : '';
    q = typeof saved.q === 'string' ? saved.q : '';
    current = typeof saved.current === 'string' ? saved.current : '';
    currentLearn = saved.currentLearn && (saved.currentLearn.mode === 'day' || saved.currentLearn.mode === 'file') && typeof saved.currentLearn.key === 'string'
      ? { mode: saved.currentLearn.mode, key: saved.currentLearn.key }
      : null;
    openSet.clear();
    if (Array.isArray(saved.open)) for (const k of saved.open) if (typeof k === 'string') openSet.add(k);
    B.render();
    if (typeof saved.scroll === 'number' && saved.scroll > 0 && $('#slist')) $('#slist').scrollTop = saved.scroll;
    return B.refresh(true);
  });
})();
