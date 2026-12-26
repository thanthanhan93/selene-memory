(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { $, esc } = B;
  const GLOBAL = 'global';
  const MAX_SHOWN = 60;
  const DAY_PAGE = 30;
  const RETRY_MS = 5000;
  const DAY_STATE = { waiting: 'chờ', partly: 'một phần', done: 'xong', empty: 'trống', failed: 'lỗi' };
  const ICONS = {
    me: '<circle cx="8" cy="5" r="2.5"/><path d="M3 13.5c.5-3 2.500-4.500 5-4.500s4.500 1.500 5 4.500"/>',
    guide: '<path d="M8 4C6.500 3 4.500 2.700 2.500 3v9.500c2-.3 4 0 5.500 1 1.500-1 3.500-1.300 5.500-1V3C11.500 2.700 9.500 3 8 4zM8 4v9.500"/>',
    config: '<path d="M2.500 5h11M2.500 11h11"/><circle cx="6" cy="5" r="1.600"/><circle cx="10" cy="11" r="1.600"/>',
    cases: '<path d="M5.500 4h8M5.500 8h8M5.500 12h8M2.500 4h.01M2.500 8h.01M2.500 12h.01"/>',
    inbox: '<path d="M2.500 9l2-6h7l2 6v4h-11zM2.500 9h3l1 2h3l1-2h3"/>',
    overview: '<rect x="2.500" y="2.500" width="11" height="11" rx="1.500"/><path d="M2.500 6.500h11M6.500 6.500v7"/>',
    decisions: '<circle cx="8" cy="8" r="5.500"/><path d="M5.500 8.200l1.800 1.800 3.300-3.700"/>',
  };
  const DEFAULT_FILES = [
    { pattern: /^me\.md$/, label: 'Hồ sơ', icon: 'me', cls: 'k-me', rank: 0 },
    { pattern: /^groups\/[^/]+\/guide\.md$/, label: 'Hướng dẫn', icon: 'guide', cls: 'k-guide', rank: 1 },
    { pattern: /^knowledge\/[^/]+\/overview\.md$/, label: 'Tổng quan', icon: 'overview', cls: 'k-overview', rank: 2 },
    { pattern: /^knowledge\/[^/]+\/decisions\.md$/, label: 'Quyết định', icon: 'decisions', cls: 'k-decisions', rank: 3 },
    { pattern: /^groups\/[^/]+\/group\.json$/, label: 'Cấu hình', icon: 'config', cls: 'k-config', rank: 4 },
    { pattern: /^groups\/[^/]+\/cases\.jsonl$/, label: 'Bài học', icon: 'cases', cls: 'k-cases', rank: 5 },
    { pattern: /^groups\/[^/]+\/inbox\.jsonl$/, label: 'Inbox', icon: 'inbox', cls: 'k-inbox', rank: 6 },
  ];
  const DEFAULTS = {
    tab: 'bank',
    learnMode: 'days',
    group: '',
    q: '',
    open: /** @type {string[]} */ ([]),
    current: '',
    currentLearn: /** @type {{ mode: string, key: string } | null} */ (null),
    scroll: 0,
    showDead: false,
  };

  const store = B.stateStore('state:sidebar', DEFAULTS);
  const openSet = new Set();
  let files = /** @type {import('../protocol.ts').BankFileRow[]} */ ([]);
  let results = /** @type {import('../protocol.ts').BankSearchResponse | null} */ (null);
  let learnData = /** @type {import('../protocol.ts').LearnDaysView | null} */ (null);
  let learnResults = /** @type {import('../protocol.ts').LearnSearchResponse | null} */ (null);
  let tab = 'bank';
  let learnMode = 'days';
  let learnRev = '';
  let learnDaysShown = DAY_PAGE;
  let currentLearn = /** @type {{ mode: string, key: string } | null} */ (null);
  let rev = '', lastQ = '', lastGroup = '', lastTab = 'bank', group = '', q = '', current = '', pollMs = 0, timer = 0, busy = false, restoredScroll = false, showDead = false;

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {string} g */
  const gLabel = g => (g === GLOBAL ? 'Dùng chung' : g === '' ? 'Ngoài nhóm' : pretty(g));
  /** @param {string} d */
  const dmy = d => (d && d.length >= 10 ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d || '');
  /** @param {{ path: string }} f */
  const baseName = f => String(f.path || '').slice(String(f.path || '').lastIndexOf('/') + 1);
  /** @param {{ path: string }} f */
  const defaultOf = f => DEFAULT_FILES.find(d => d.pattern.test(String(f.path || ''))) ?? null;
  /** @param {{ path: string }} f */
  const rankOf = f => { const d = defaultOf(f); return d ? d.rank : Infinity; };
  /** @param {{ path: string, kind: string, name: string }} f */
  const fname = f => (defaultOf(f) ? baseName(f) : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : pretty(f.name));
  /** @param {{ path: string, kind: string, name: string }} a @param {{ path: string, kind: string, name: string }} b */
  const byName = (a, b) => fname(a).localeCompare(fname(b));
  /** @param {{ path: string, kind: string, name: string }} a @param {{ path: string, kind: string, name: string }} b */
  const byKn = (a, b) => rankOf(a) - rankOf(b) || byName(a, b);
  /** @param {{ path: string }} f */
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
    showDead,
  }, debounce);

  /** @param {import('../protocol.ts').BankFileRow[]} list */
  function buildTree(list) {
    /** @type {Map<string, { guides: import('../protocol.ts').BankFileRow[], howtos: import('../protocol.ts').BankFileRow[], gfiles: import('../protocol.ts').BankFileRow[], knowledgeByRepo: Map<string, import('../protocol.ts').BankFileRow[]> }>} */
    const groups = new Map();
    /** @type {{ knowledgeByRepo: Map<string, import('../protocol.ts').BankFileRow[]> }} */
    const shared = { knowledgeByRepo: new Map() };
    let me = /** @type {import('../protocol.ts').BankFileRow | null} */ (null);
    const ensure = (/** @type {string} */ g) => {
      let node = groups.get(g);
      if (!node) { node = { guides: [], howtos: [], gfiles: [], knowledgeByRepo: new Map() }; groups.set(g, node); }
      return node;
    };
    const sharedRepo = (/** @type {string} */ r) => {
      let arr = shared.knowledgeByRepo.get(r);
      if (!arr) { arr = []; shared.knowledgeByRepo.set(r, arr); }
      return arr;
    };
    for (const f of list) {
      if (f.kind === 'me') { if (!me) me = f; continue; }
      if (f.kind === 'knowledge') {
        if (f.repo === GLOBAL || !f.group) { sharedRepo(f.repo).push(f); continue; }
        const node = ensure(f.group);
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
    for (const arr of shared.knowledgeByRepo.values()) arr.sort(byKn);
    return { groups, shared, me };
  }

  /** @param {import('../protocol.ts').BankFileRow} f */
  const fileRow = f => {
    const d = defaultOf(f);
    const meta = d ? `<span class="tag">${esc(d.label)}</span>` : `<span class="num">${esc(B.dm(f.date))}</span>`;
    const icon = d ? `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${ICONS[/** @type {keyof typeof ICONS} */ (d.icon)]}</svg>` : '';
    return `<button class="nv fr${d ? ` sys ${d.cls}` : ''}" data-f="${esc(f.path)}"${curAttr(f)} title="${esc(f.path)}"><b>${icon}<span class="el${f.dead ? ' old' : ''}">${esc(d ? baseName(f) : fname(f))}</span>${meta}</b></button>`;
  };

  /** @param {string} label @param {string} cls @param {import('../protocol.ts').BankFileRow[]} list */
  function sectionHtml(label, cls, list) {
    if (!list.length) return '';
    return `<div class="${cls}"><div class="tg2 ty">${esc(label)}</div>${list.map(fileRow).join('')}</div>`;
  }

  /** @param {string} scope @param {Map<string, import('../protocol.ts').BankFileRow[]>} byRepo @param {string[]} repos */
  function repoHtml(scope, byRepo, repos) {
    return repos.map(r => {
      const arr = byRepo.get(r) || [];
      const rk = `k:${scope}:${r}`;
      const ro = openSet.has(rk);
      return `<button class="tg2 rp1" data-tw="${esc(rk)}" aria-expanded="${ro}">${B.car(ro)}<span class="el">${esc(r)}</span><span class="num">${arr.length}</span></button>${ro ? arr.map(fileRow).join('') : ''}`;
    }).join('');
  }

  /** @param {string} g @param {{ guides: import('../protocol.ts').BankFileRow[], howtos: import('../protocol.ts').BankFileRow[], gfiles: import('../protocol.ts').BankFileRow[], knowledgeByRepo: Map<string, import('../protocol.ts').BankFileRow[]> }} node */
  function groupHtml(g, node) {
    const key = `g:${g}`;
    const on = !!group || openSet.has(key);
    const knCount = [...node.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const total = node.guides.length + node.howtos.length + node.gfiles.length + knCount;
    const head = group ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(g))}</span><span class="num">${total}</span></button>`;
    if (!on) return head;
    const system = [...node.guides, ...node.gfiles]
      .filter(f => defaultOf(f))
      .sort((a, b) => rankOf(a) - rankOf(b));
    const other = node.gfiles.filter(f => !defaultOf(f));
    const repos = [...node.knowledgeByRepo.keys()].sort();
    const kn = repoHtml(g, node.knowledgeByRepo, repos);
    return `${head}<div class="tgb">`
      + system.map(fileRow).join('')
      + sectionHtml('Howto', 'ty-h', node.howtos)
      + (kn ? `<div class="ty-k"><div class="tg2 ty">Knowledge</div>${kn}</div>` : '')
      + sectionHtml('File khác', 'ty-x', other)
      + `</div>`;
  }

  /** @param {{ knowledgeByRepo: Map<string, import('../protocol.ts').BankFileRow[]> }} shared */
  function sharedHtml(shared) {
    const repos = [...shared.knowledgeByRepo.keys()].sort((a, b) => (a === GLOBAL ? -1 : b === GLOBAL ? 1 : a.localeCompare(b)));
    const total = [...shared.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    if (!total) return '';
    const key = `g:${GLOBAL}`;
    const on = !!group || openSet.has(key);
    const head = group ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(GLOBAL))}</span><span class="num">${total}</span></button>`;
    if (!on) return head;
    return `${head}<div class="tgb">${repoHtml(GLOBAL, shared.knowledgeByRepo, repos)}</div>`;
  }

  /** @param {import('../protocol.ts').BankFileRow[]} list */
  function deadToggleHtml(list) {
    const dead = list.filter(f => f.dead && (
      !group ? true
        : group === GLOBAL ? f.kind === 'knowledge' && (f.repo === GLOBAL || !f.group)
          : f.group === group
    )).length;
    if (!dead) return '';
    return `<button class="more-btn" data-dead-toggle="1" aria-pressed="${showDead}">${showDead ? `Ẩn note đã bỏ (${dead})` : `Hiện note đã bỏ (${dead})`}</button>`;
  }

  /** @param {import('../protocol.ts').BankSearchHit[]} list @param {number} total */
  function searchHtml(list, total) {
    const shown = list.slice(0, MAX_SHOWN);
    const head = shown.length ? `${total} file khớp${total > MAX_SHOWN ? `, hiện ${shown.length} file đầu` : ''}` : `Không có file nào khớp “${esc(q)}”.`;
    return `<p class="none num">${head}</p>${shown.map(f => `<button class="hit" data-f="${esc(f.path)}"${curAttr(f)}><span class="hh1"><b>${esc(fname(f))}</b><span class="soft">${esc(f.kind === 'knowledge' && f.group ? f.repo : gLabel(f.kind === 'knowledge' ? GLOBAL : f.group || ''))}</span></span><span>${esc(f.before || '')}${f.hit ? `<mark>${esc(f.hit)}</mark>` : ''}${esc(f.after || '')}</span></button>`).join('')}`;
  }

  /** @param {import('../protocol.ts').LearnSearchHit[]} list @param {number} total */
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
    const rows = shown.map((/** @type {import('../protocol.ts').LearnDaySummary} */ d) => {
      const stateLabel = DAY_STATE[/** @type {'waiting'} */ (d.state)] || d.state || '';
      const hot = d.state === 'waiting' || d.state === 'partly';
      const err = d.state === 'failed';
      const rightLabel = `${d.waiting}/${d.count}`;
      return `<button class="nv lr-day${hot ? ' hot' : ''}${err ? ' err' : ''}" data-learn-day="${esc(d.day)}"${curLearnAttr('day', d.day)}>`
        + `<b><span class="el num">${esc(dmy(d.day))}</span><span class="num">${esc(rightLabel)}</span></b>`
        + `<div class="lr-meta"><span class="st">${esc(stateLabel)}</span></div>`
        + `</button>`;
    }).join('');
    return rows + (remain > 0 ? `<button class="more-btn num" data-learn-more-days="1">Xem thêm (${remain})</button>` : '');
  }

  function learnFilesHtml() {
    const allFiles = Array.isArray(learnData && learnData.files) ? learnData.files : [];
    const filtered = group ? allFiles.filter((/** @type {import('../protocol.ts').LearnFileSummary} */ f) => groupOfTarget(f.target) === group) : allFiles;
    if (!filtered.length) return '<p class="none">Chưa có file nào.</p>';
    return filtered.map((/** @type {import('../protocol.ts').LearnFileSummary} */ f) => {
      return `<button class="nv lr-file" data-learn-file="${esc(f.target)}"${curLearnAttr('file', f.target)} title="${esc(f.target)}">`
        + `<b><span class="el">${esc(f.target)}</span><span class="num">${esc(f.count)}</span></b>`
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
      const names = [...new Set(allFiles.map((/** @type {import('../protocol.ts').LearnFileSummary} */ f) => groupOfTarget(f.target)).filter(Boolean))].sort();
      const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, gLabel(g)])];
      sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === group ? ' selected' : ''}>${esc(label)}</option>`).join('');
      return;
    }
    sel.hidden = false;
    const visible = showDead ? files : files.filter(f => !f.dead);
    const { groups, shared } = buildTree(visible);
    const names = [...groups.keys()].sort();
    const sharedCount = [...shared.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, gLabel(g)]), ...(sharedCount ? [[GLOBAL, gLabel(GLOBAL)]] : [])];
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
    const visible = showDead ? files : files.filter(f => !f.dead);
    const { groups, shared, me } = buildTree(visible);
    const names = [...groups.keys()].sort();
    const parts = [];
    if (me) parts.push(fileRow(me));
    for (const g of names) {
      if (group && group !== g) continue;
      parts.push(groupHtml(g, /** @type {any} */ (groups.get(g))));
    }
    const sharedBlock = sharedHtml(shared);
    if ((!group || group === GLOBAL) && sharedBlock) parts.push(sharedBlock);
    const tree = parts.join('') || `<p class="none">${visible.length ? 'Chưa có file nào ở đây.' : 'Bank chưa có file nào.'}</p>`;
    return tree + deadToggleHtml(files);
  };

  B.render = () => {
    renderTabs();
    const sq = $('#sq');
    if (sq && sq.value !== q) sq.value = q;
    renderFilter();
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

  B.setFiles = (/** @type {import('../protocol.ts').BankFileRow[]} */ next) => { files = next; };
  B.setResults = (/** @type {import('../protocol.ts').BankSearchResponse | null} */ next) => { results = next; };
  B.setLearnData = (/** @type {import('../protocol.ts').LearnDaysView} */ next) => { learnData = next; B.render(); };
  B.setLearnResults = (/** @type {import('../protocol.ts').LearnSearchResponse | null} */ next) => { learnResults = next; B.render(); };
  B.setTab = (/** @type {string} */ next) => { tab = next === 'learn' ? 'learn' : 'bank'; persist(); B.render(); };
  B.getState = () => ({ tab, learnMode, group, q, open: [...openSet], current, currentLearn, scroll: ($('#slist') && $('#slist').scrollTop) || 0, showDead });

  B.refresh = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const out = /** @type {import('../protocol.ts').FilesResponse} */ (await B.request('files', { rev: force ? '' : rev }));
      let changed = false;
      if (out && !out.unchanged) {
        rev = /** @type {import('../protocol.ts').FilesView} */ (out).rev || '';
        pollMs = /** @type {import('../protocol.ts').FilesView} */ (out).pollMs || 0;
        files = /** @type {import('../protocol.ts').FilesView} */ (out).files || [];
        changed = true;
        if (tab === 'bank' && group && group !== GLOBAL && !files.some(f => f.group === group)) {
          group = '';
          persist();
        }
      }
      const lOut = /** @type {import('../protocol.ts').LearnDaysResponse | null} */ (await B.request('learnDays', { rev: force ? '' : learnRev }).catch(() => null));
      if (lOut && !lOut.unchanged) {
        learnRev = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut).rev || '';
        if (/** @type {import('../protocol.ts').LearnDaysView} */ (lOut).pollMs) pollMs = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut).pollMs;
        learnData = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut);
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
          learnResults = /** @type {import('../protocol.ts').LearnSearchResponse} */ (await B.request('learnSearch', { q: trimmed, group }));
        } else {
          results = /** @type {import('../protocol.ts').BankSearchResponse} */ (await B.request('bankSearch', { q: trimmed, group }));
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
    const b = e.target.closest('[data-stab],[data-lmode],[data-learn-day],[data-learn-file],[data-learn-more-days],[data-dead-toggle],[data-f],[data-tw]');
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
    } else if (b.dataset.deadToggle) {
      showDead = !showDead;
      persist();
      B.render();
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
    B.bridge.plugin.on('bank.open', (/** @type {import('../protocol.ts').BankOpenEvent} */ payload) => {
      if (payload && typeof payload.path === 'string' && payload.path !== current) {
        current = payload.path;
        currentLearn = null;
        persist();
        B.render();
      }
    });
    B.bridge.plugin.on('bank.learn', (/** @type {import('../protocol.ts').BankLearnEvent} */ payload) => {
      if (payload && (payload.mode === 'day' || payload.mode === 'file') && typeof payload.key === 'string') {
        currentLearn = { mode: payload.mode, key: payload.key };
        current = '';
        persist();
        B.render();
      }
    });
  }

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(([, saved]) => {
    tab = saved.tab === 'learn' ? 'learn' : 'bank';
    learnMode = saved.learnMode === 'files' ? 'files' : 'days';
    group = typeof saved.group === 'string' ? saved.group : '';
    q = typeof saved.q === 'string' ? saved.q : '';
    current = typeof saved.current === 'string' ? saved.current : '';
    showDead = saved.showDead === true;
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
