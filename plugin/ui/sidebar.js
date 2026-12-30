(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { $, esc } = B;
  const GLOBAL = 'global';
  const MAX_SHOWN = 60;
  const DAY_PAGE = 30;
  const RETRY_MS = 5000;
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
    bankGroup: '',
    learnGroup: '',
    q: '',
    open: /** @type {string[]} */ ([]),
    current: '',
    currentLearn: /** @type {{ mode: string, key: string } | null} */ (null),
    scroll: 0,
    showDead: false,
    lclosed: /** @type {string[]} */ ([]),
  };

  const store = B.stateStore('state:sidebar', DEFAULTS);
  const openSet = new Set();
  const closedSet = new Set();
  let files = /** @type {import('../protocol.ts').BankFileRow[]} */ ([]);
  let results = /** @type {import('../protocol.ts').BankSearchResponse | null} */ (null);
  let learnData = /** @type {import('../protocol.ts').LearnDaysView | null} */ (null);
  let learnResults = /** @type {import('../protocol.ts').LearnSearchResponse | null} */ (null);
  let tab = 'bank';
  let learnMode = 'days';
  let learnRev = '';
  let learnDaysShown = DAY_PAGE;
  let currentLearn = /** @type {{ mode: string, key: string } | null} */ (null);
  let rev = '', lastQ = '', lastGroup = '', lastTab = 'bank', bankGroup = '', learnGroup = '', q = '', current = '', pollMs = 0, timer = 0, busy = false, pendingRefresh = false, pendingForce = false, restoredScroll = false, showDead = false;

  const curGroup = () => (tab === 'learn' ? learnGroup : bankGroup);
  /** @param {string} value */
  const setCurGroup = value => {
    if (tab === 'learn') learnGroup = value;
    else bankGroup = value;
  };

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

  /** @param {string} g */
  const validLearnGroup = g => {
    const list = learnData && Array.isArray(learnData.files) ? learnData.files : [];
    if (g === '__me__') return list.some(f => f.target === 'me.md');
    return list.some(f => groupOfTarget(f.target) === g);
  };

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => store.save({
    tab,
    learnMode,
    bankGroup,
    learnGroup,
    group: '',
    q,
    open: [...openSet],
    current,
    currentLearn,
    scroll: ($('#slist') && $('#slist').scrollTop) || 0,
    showDead,
    lclosed: [...closedSet],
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
    const on = !!bankGroup || openSet.has(key);
    const knCount = [...node.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const total = node.guides.length + node.howtos.length + node.gfiles.length + knCount;
    const head = bankGroup ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(g))}</span><span class="num">${total}</span></button>`;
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
    const on = !!bankGroup || openSet.has(key);
    const head = bankGroup ? '' : `<button class="tg1" data-tw="${esc(key)}" aria-expanded="${on}">${B.car(on)}<span class="el">${esc(gLabel(GLOBAL))}</span><span class="num">${total}</span></button>`;
    if (!on) return head;
    return `${head}<div class="tgb">${repoHtml(GLOBAL, shared.knowledgeByRepo, repos)}</div>`;
  }

  /** @param {import('../protocol.ts').BankFileRow[]} list */
  function deadToggleHtml(list) {
    const dead = list.filter(f => f.dead && (
      !bankGroup ? true
        : bankGroup === GLOBAL ? f.kind === 'knowledge' && (f.repo === GLOBAL || !f.group)
          : f.group === bankGroup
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

  /** @param {string} text @param {string} needle */
  function highlight(text, needle) {
    const raw = String(text || '');
    const t = String(needle || '').trim();
    if (!t) return esc(raw);
    const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    let out = '';
    let last = 0;
    for (const m of raw.matchAll(re)) {
      const i = m.index ?? 0;
      if (i > last) out += esc(raw.slice(last, i));
      out += `<mark>${esc(m[0])}</mark>`;
      last = i + m[0].length;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  /** @param {import('../protocol.ts').LearnSearchHit[]} list @param {number} total */
  function learnSearchHtml(list, total) {
    const shown = list.slice(0, MAX_SHOWN);
    const head = shown.length ? `${total} đề xuất khớp${total > MAX_SHOWN ? `, hiện ${shown.length} dòng đầu` : ''}` : `Không có đề xuất nào khớp “${esc(q)}”.`;
    return `<p class="none num">${head}</p>${shown.map(r => {
      const label = r.title || r.target || `#${r.number}`;
      return `<button class="hit" data-learn-day="${esc(r.day)}" data-learn-num="${esc(r.number)}"${curLearnAttr('day', r.day)}><span class="hh1"><b>${highlight(label, q)}</b><span class="soft num">${esc(dmy(r.day))} #${esc(r.number)}</span></span><span>${highlight(r.snippet || '', q)}</span></button>`;
    }).join('')}`;
  }

  function learnSubToggleHtml() {
    return `<div class="seg lsub" role="group" aria-label="Chế độ xem Học">`
      + `<button data-lmode="days" aria-pressed="${learnMode === 'days'}">Theo ngày</button>`
      + `<button data-lmode="files" aria-pressed="${learnMode === 'files'}">Theo file</button>`
      + `</div>`;
  }

  /** @param {import('../protocol.ts').LearnFileSummary} f @returns {'me' | 'guide' | 'howto'} */
  function learnKindOf(f) {
    if (f.kind === 'me' || f.kind === 'guide' || f.kind === 'howto') return f.kind;
    if (f.target === 'me.md') return 'me';
    if (/^groups\/[^/]+\/guide\.md$/.test(f.target)) return 'guide';
    return 'howto';
  }

  /** @param {string} target */
  const targetBase = target => String(target || '').slice(String(target || '').lastIndexOf('/') + 1);

  /** @param {import('../protocol.ts').LearnFileSummary} f */
  const learnDisplayName = f => {
    const kind = learnKindOf(f);
    if (kind === 'me') return 'me.md';
    if (kind === 'guide') return 'guide.md';
    return pretty(targetBase(f.target).replace(/\.md$/, ''));
  };

  /** @param {import('../protocol.ts').LearnFileSummary} a @param {import('../protocol.ts').LearnFileSummary} b */
  const learnFileSort = (a, b) => {
    const rank = (/** @type {import('../protocol.ts').LearnFileSummary} */ f) => {
      const kind = learnKindOf(f);
      return kind === 'guide' ? 0 : kind === 'howto' ? 1 : 2;
    };
    return rank(a) - rank(b) || learnDisplayName(a).localeCompare(learnDisplayName(b));
  };

  /** @param {import('../protocol.ts').LearnFileSummary} f */
  function learnFileRow(f) {
    const kind = learnKindOf(f);
    const tag = kind === 'me' ? 'Hồ sơ' : kind === 'guide' ? 'Hướng dẫn' : '';
    const icon = kind === 'me' ? ICONS.me : kind === 'guide' ? ICONS.guide : '';
    const svg = icon ? `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${icon}</svg>` : '';
    const dot = Number(f.unapproved) > 0 ? '<span class="unapp-dot" title="Có sửa ngoài tab Học"></span>' : '';
    const sys = tag ? ` sys k-${kind}` : '';
    return `<button class="nv lr-file${sys}" data-learn-file="${esc(f.target)}"${curLearnAttr('file', f.target)} title="${esc(f.target)}">`
      + `<b>${svg}<span class="el">${esc(learnDisplayName(f))}</span><span class="cnt-wrap">${tag ? `<span class="tag-mini">${esc(tag)}</span>` : ''}${dot}<span class="num">${esc(Number(f.count) || 0)}</span></span></b>`
      + `</button>`;
  }

  /** @param {import('../protocol.ts').LearnDaySummary} d */
  function learnDayRow(d) {
    const waiting = Number(d.waiting) || 0;
    const count = Number(d.count) || 0;
    const failed = Number(d.failed) || 0;
    const accepted = Number(d.accepted) || 0;
    const rejected = Number(d.rejected) || 0;
    const err = failed > 0 || d.state === 'failed';
    const badge = failed > 0
      ? '<span class="rstat err num">lỗi</span>'
      : waiting > 0
        ? `<span class="rstat wait num"><span class="dot wait"></span>${esc(waiting)} chờ</span>`
        : `<span class="rstat ok num">✓ ${esc(count)}</span>`;
    const meta = waiting > 0
      ? `<span>${esc(`${count} mục`)}</span>`
      : err
        ? `<span>${esc(`${accepted} nhận · ${rejected} bỏ`)}</span>`
        : `<span class="d1-acc num">+${esc(accepted)} nhận</span><span class="d1-sep">·</span><span class="d1-rej num">×${esc(rejected)} bỏ</span>`;
    return `<button class="nv lr-day${waiting > 0 ? ' hot' : ''}${err ? ' err' : ''}" data-learn-day="${esc(d.day)}"${curLearnAttr('day', d.day)}>`
      + `<b><span class="el num">${esc(dmy(d.day))}</span>${d.kind === 'tidy' ? '<span class="kind-chip">Tidy</span>' : ''}${badge}</b>`
      + `<div class="lr-meta">${meta}</div>`
      + `</button>`;
  }

  /** @param {string} day */
  const monthLabel = day => `Tháng ${Number(day.slice(5, 7))}/${day.slice(0, 4)}`;

  function learnDaysHtml() {
    if (!learnData || learnData.neverRun) return '<p class="none">Chưa có lần học nào.</p>';
    const allDays = Array.isArray(learnData.days) ? learnData.days : [];
    if (!allDays.length) return '<p class="none">Chưa có lần học nào.</p>';
    /** @param {import('../protocol.ts').LearnDaySummary} d */
    const isPending = d => (Number(d.waiting) || 0) > 0 || (Number(d.failed) || 0) > 0 || d.state === 'failed';
    const page = allDays.slice(0, learnDaysShown);
    const pageSet = new Set(page.map(d => d.day));
    const shown = [...page, ...allDays.filter(d => !pageSet.has(d.day) && isPending(d))];
    const remain = allDays.length - shown.length;
    const multiMonth = new Set(allDays.map(d => d.day.slice(0, 7))).size > 1;
    /** @param {import('../protocol.ts').LearnDaySummary[]} list */
    const rowsHtml = list => {
      let html = '';
      let lastMonth = '';
      for (const d of list) {
        const month = d.day.slice(0, 7);
        if (multiMonth && month !== lastMonth) {
          html += `<div class="month-lbl num">${esc(monthLabel(d.day))}</div>`;
          lastMonth = month;
        }
        html += learnDayRow(d);
      }
      return html;
    };
    const pending = shown.filter(isPending);
    const done = shown.filter(d => !isPending(d));
    let html = '';
    if (pending.length) html += `<div class="sec-lbl">Chờ xử lý (${pending.length})</div>${rowsHtml(pending)}`;
    if (done.length) html += `<div class="sec-lbl">Đã xong (${done.length})</div>${rowsHtml(done)}`;
    return html + (remain > 0 ? `<button class="more-btn num" data-learn-more-days="1">Xem thêm (${remain})</button>` : '');
  }

  function learnFilesHtml() {
    const allFiles = learnData && Array.isArray(learnData.files) ? learnData.files : [];
    const visible = allFiles.filter(f => (Number(f.count) || 0) > 0 || (Number(f.unapproved) || 0) > 0);
    const me = visible.find(f => f.target === 'me.md' || learnKindOf(f) === 'me') || null;
    if (learnGroup === '__me__') return me ? learnFileRow(me) : '<p class="none">Chưa có file nào.</p>';
    /** @type {Map<string, import('../protocol.ts').LearnFileSummary[]>} */
    const byGroup = new Map();
    for (const f of visible) {
      if (f === me) continue;
      const g = groupOfTarget(f.target);
      const arr = byGroup.get(g);
      if (arr) arr.push(f);
      else byGroup.set(g, [f]);
    }
    const parts = [];
    if (me) parts.push(learnFileRow(me));
    if (learnGroup) {
      const items = [...(byGroup.get(learnGroup) || [])].sort(learnFileSort);
      if (parts.length && items.length) parts.push('<div class="pin-sep"></div>');
      for (const f of items) parts.push(learnFileRow(f));
      return parts.length ? parts.join('') : '<p class="none">Chưa có file nào.</p>';
    }
    for (const g of [...byGroup.keys()].sort()) {
      const items = [...(byGroup.get(g) || [])].sort(learnFileSort);
      if (!items.length) continue;
      const key = `lg:${g}`;
      const open = !closedSet.has(key);
      parts.push(`<button class="tg1" data-ltw="${esc(key)}" aria-expanded="${open}">${B.car(open)}<span class="el">${esc(gLabel(g))}</span><span class="num">${items.length}</span></button>`);
      if (open) parts.push(`<div class="tgb">${items.map(learnFileRow).join('')}</div>`);
    }
    return parts.length ? parts.join('') : '<p class="none">Chưa có file nào.</p>';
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
      const allFiles = learnData && Array.isArray(learnData.files) ? learnData.files : [];
      const names = [...new Set(allFiles.map((/** @type {import('../protocol.ts').LearnFileSummary} */ f) => groupOfTarget(f.target)).filter(Boolean))].sort();
      const opts = [['', 'Tất cả nhóm'], ['__me__', 'Hồ sơ (me.md)'], ...names.map(g => [g, gLabel(g)])];
      sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === learnGroup ? ' selected' : ''}>${esc(label)}</option>`).join('');
      return;
    }
    sel.hidden = false;
    const visible = showDead ? files : files.filter(f => !f.dead);
    const { groups, shared } = buildTree(visible);
    const names = [...groups.keys()].sort();
    const sharedCount = [...shared.knowledgeByRepo.values()].reduce((n, l) => n + l.length, 0);
    const opts = [['', 'Tất cả nhóm'], ...names.map(g => [g, gLabel(g)]), ...(sharedCount ? [[GLOBAL, gLabel(GLOBAL)]] : [])];
    sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === bankGroup ? ' selected' : ''}>${esc(label)}</option>`).join('');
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
      if (bankGroup && bankGroup !== g) continue;
      parts.push(groupHtml(g, /** @type {any} */ (groups.get(g))));
    }
    const sharedBlock = sharedHtml(shared);
    if ((!bankGroup || bankGroup === GLOBAL) && sharedBlock) parts.push(sharedBlock);
    const tree = parts.join('') || `<p class="none">${visible.length ? 'Chưa có file nào ở đây.' : 'Bank chưa có file nào.'}</p>`;
    return tree + deadToggleHtml(files);
  };

  const FOCUS_ATTRS = [
    ['learnDay', 'data-learn-day'],
    ['learnFile', 'data-learn-file'],
    ['learnNum', 'data-learn-num'],
    ['learnMoreDays', 'data-learn-more-days'],
    ['deadToggle', 'data-dead-toggle'],
    ['ltw', 'data-ltw'],
    ['tw', 'data-tw'],
    ['lmode', 'data-lmode'],
    ['stab', 'data-stab'],
    ['f', 'data-f'],
  ];

  /** @param {any} node @returns {string} */
  function focusIdentityOf(node) {
    const ds = node && node.dataset;
    if (!ds) return '';
    const parts = [];
    for (const [key, attr] of FOCUS_ATTRS) {
      const value = ds[key];
      if (typeof value === 'string' && value && !/["\\]/.test(value)) parts.push(`[${attr}="${value}"]`);
    }
    return parts.join('');
  }

  /** @param {any} list @param {string} sel */
  function restoreFocus(list, sel) {
    if (!sel || !list || typeof list.querySelector !== 'function') return;
    const node = /** @type {any} */ (list.querySelector(sel));
    if (node && !node.disabled && typeof node.focus === 'function') node.focus();
  }

  B.render = () => {
    renderTabs();
    const sq = $('#sq');
    if (sq) {
      if (sq.value !== q) sq.value = q;
      const ph = tab === 'learn' ? 'Tìm đề xuất Học' : 'Tìm file, nội dung';
      sq.placeholder = ph;
      sq.setAttribute('aria-label', ph);
    }
    renderFilter();
    const list = $('#slist');
    if (list) {
      const focusSel = focusIdentityOf(document.activeElement);
      list.innerHTML = B.sidebarHtml();
      restoreFocus(list, focusSel);
    }
  };

  /** @param {string} path */
  const selectFile = path => {
    current = path;
    currentLearn = null;
    persist();
    B.render();
    if (B.request) B.request('openFile', { path }).catch(B.fail);
  };

  /** @param {'day'|'file'} mode @param {string} key @param {number} [number] */
  const selectLearn = (mode, key, number) => {
    currentLearn = { mode, key };
    current = '';
    persist();
    B.render();
    const payload = typeof number === 'number' && number > 0 ? { mode, key, number } : { mode, key };
    if (B.request) B.request('openLearn', payload).catch(B.fail);
  };

  B.setFiles = (/** @type {import('../protocol.ts').BankFileRow[]} */ next) => { files = next; };
  B.setResults = (/** @type {import('../protocol.ts').BankSearchResponse | null} */ next) => { results = next; };
  B.setLearnData = (/** @type {import('../protocol.ts').LearnDaysView} */ next) => { learnData = next; B.render(); };
  B.setLearnResults = (/** @type {import('../protocol.ts').LearnSearchResponse | null} */ next) => { learnResults = next; B.render(); };
  B.setTab = (/** @type {string} */ next) => { tab = next === 'learn' ? 'learn' : 'bank'; persist(); B.render(); };
  B.getState = () => ({ tab, learnMode, group: curGroup(), bankGroup, learnGroup, q, open: [...openSet], current, currentLearn, scroll: ($('#slist') && $('#slist').scrollTop) || 0, showDead, lclosed: [...closedSet] });

  const refreshKey = () => `${tab}|${curGroup()}|${q.trim()}`;

  B.refresh = async (force = false) => {
    if (busy) {
      pendingRefresh = true;
      pendingForce = force || pendingForce;
      return;
    }
    busy = true;
    const key = refreshKey();
    const stale = () => refreshKey() !== key;
    let changed = false;
    const flushRender = () => {
      if (!changed) return;
      B.render();
      if (!restoredScroll) {
        const savedScroll = store.get().scroll;
        if (savedScroll && $('#slist')) $('#slist').scrollTop = savedScroll;
        restoredScroll = true;
      }
    };
    const staleAbort = () => {
      if (!stale()) return false;
      pendingRefresh = true;
      if (changed) B.render();
      return true;
    };
    try {
      const out = /** @type {import('../protocol.ts').FilesResponse} */ (await B.request('files', { rev: force ? '' : rev }));
      if (staleAbort()) return;
      if (out && !out.unchanged) {
        rev = /** @type {import('../protocol.ts').FilesView} */ (out).rev || '';
        pollMs = /** @type {import('../protocol.ts').FilesView} */ (out).pollMs || 0;
        files = /** @type {import('../protocol.ts').FilesView} */ (out).files || [];
        changed = true;
        if (bankGroup && bankGroup !== GLOBAL && !files.some(f => f.group === bankGroup)) {
          bankGroup = '';
          results = null;
          persist();
        }
      }
      const lOut = /** @type {import('../protocol.ts').LearnDaysResponse} */ (await B.request('learnDays', { rev: force ? '' : learnRev }));
      if (staleAbort()) return;
      if (!lOut.unchanged) {
        learnRev = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut).rev || '';
        if (/** @type {import('../protocol.ts').LearnDaysView} */ (lOut).pollMs) pollMs = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut).pollMs;
        learnData = /** @type {import('../protocol.ts').LearnDaysView} */ (lOut);
        changed = true;
        if (learnGroup && !validLearnGroup(learnGroup)) {
          learnGroup = '';
          learnResults = null;
          persist();
        }
      }
      const trimmed = q.trim();
      const searchGroup = curGroup();
      const searchTab = tab;
      if (!trimmed) {
        if (results) { results = null; changed = true; }
        if (learnResults) { learnResults = null; changed = true; }
        lastQ = '';
        lastGroup = searchGroup;
        lastTab = searchTab;
      } else if (force || changed || trimmed !== lastQ || searchGroup !== lastGroup || searchTab !== lastTab) {
        const searchRes = searchTab === 'learn'
          ? /** @type {import('../protocol.ts').LearnSearchResponse} */ (await B.request('learnSearch', { q: trimmed, group: searchGroup }))
          : /** @type {import('../protocol.ts').BankSearchResponse} */ (await B.request('bankSearch', { q: trimmed, group: searchGroup }));
        if (staleAbort()) return;
        if (searchTab === 'learn') learnResults = /** @type {import('../protocol.ts').LearnSearchResponse} */ (searchRes);
        else results = /** @type {import('../protocol.ts').BankSearchResponse} */ (searchRes);
        lastQ = trimmed;
        lastGroup = searchGroup;
        lastTab = searchTab;
        changed = true;
      }
      flushRender();
      B.clearFail();
    } catch (e) {
      flushRender();
      B.fail(e);
    } finally {
      busy = false;
      if (pendingRefresh) {
        const nextForce = pendingForce;
        pendingRefresh = false;
        pendingForce = false;
        return B.refresh(nextForce);
      }
    }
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
      setCurGroup(e.target.value);
      persist();
      if (q.trim()) {
        if (tab === 'learn') learnResults = null;
        else results = null;
        B.render();
        B.refresh(true);
      } else B.render();
    }
  });

  const NAV_SEL = '#slist button[data-f],#slist button[data-learn-day],#slist button[data-learn-file]';

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (e.key === 'ArrowDown' && e.target.id === 'sq') {
      const first = document.querySelector(NAV_SEL);
      if (first) { e.preventDefault(); /** @type {HTMLElement} */ (first).focus(); }
      return;
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && typeof e.target.closest === 'function') {
      const item = e.target.closest('button[data-f],button[data-learn-day],button[data-learn-file]');
      if (!item) return;
      const items = [...document.querySelectorAll(NAV_SEL)];
      const idx = items.indexOf(item);
      if (idx === -1) return;
      e.preventDefault();
      if (e.key === 'ArrowDown') {
        const next = items[idx + 1];
        if (next) /** @type {HTMLElement} */ (next).focus();
      } else if (idx === 0) {
        const sq = $('#sq');
        if (sq && typeof sq.focus === 'function') sq.focus();
      } else {
        /** @type {HTMLElement} */ (items[idx - 1]).focus();
      }
    }
  });

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('[data-stab],[data-lmode],[data-learn-day],[data-learn-file],[data-learn-more-days],[data-dead-toggle],[data-ltw],[data-f],[data-tw]');
    if (!b) return;
    if (b.dataset.stab) {
      const next = b.dataset.stab === 'learn' ? 'learn' : 'bank';
      if (next !== tab) {
        tab = next;
        persist();
        if (q.trim()) {
          if (tab === 'learn') learnResults = null;
          else results = null;
          B.render();
          B.refresh(true);
        } else B.render();
      }
    } else if (b.dataset.lmode) {
      learnMode = b.dataset.lmode === 'files' ? 'files' : 'days';
      persist();
      B.render();
    } else if (b.dataset.learnMoreDays) {
      learnDaysShown += DAY_PAGE;
      B.render();
    } else if (b.dataset.learnDay) {
      const num = b.dataset.learnNum ? Number(b.dataset.learnNum) : undefined;
      selectLearn('day', b.dataset.learnDay, num && Number.isInteger(num) && num > 0 ? num : undefined);
    } else if (b.dataset.learnFile) {
      selectLearn('file', b.dataset.learnFile);
    } else if (b.dataset.deadToggle) {
      showDead = !showDead;
      persist();
      B.render();
    } else if (b.dataset.ltw) {
      const k = b.dataset.ltw;
      if (closedSet.has(k)) closedSet.delete(k); else closedSet.add(k);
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

  /** @param {string} path */
  function expandParentsForFile(path) {
    const f = files.find(x => x.path === path);
    if (f) {
      if (f.kind === 'me') return;
      if (f.kind === 'knowledge') {
        if (f.repo === GLOBAL || !f.group) { openSet.add(`g:${GLOBAL}`); openSet.add(`k:${GLOBAL}:${f.repo}`); }
        else { openSet.add(`g:${f.group}`); openSet.add(`k:${f.group}:${f.repo}`); }
        return;
      }
      if (f.group) openSet.add(`g:${f.group}`);
      return;
    }
    const gm = /^groups\/([^/]+)\//.exec(path);
    if (gm) { openSet.add(`g:${gm[1]}`); return; }
    const km = /^knowledge\/([^/]+)\//.exec(path);
    if (km) {
      openSet.add(`g:${GLOBAL}`);
      openSet.add(`k:${GLOBAL}:${km[1]}`);
    }
  }

  function scrollActiveIntoView() {
    const list = $('#slist');
    const active = list && typeof list.querySelector === 'function' ? list.querySelector('[aria-current="true"]') : null;
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }

  if (B.bridge && B.bridge.plugin && typeof B.bridge.plugin.on === 'function') {
    B.bridge.plugin.on('bank.open', (/** @type {import('../protocol.ts').BankOpenEvent} */ payload) => {
      if (payload && typeof payload.path === 'string') {
        current = payload.path;
        currentLearn = null;
        tab = 'bank';
        expandParentsForFile(payload.path);
        persist();
        B.render();
        scrollActiveIntoView();
      }
    });
    B.bridge.plugin.on('bank.learn', (/** @type {import('../protocol.ts').BankLearnEvent} */ payload) => {
      if (payload && (payload.mode === 'day' || payload.mode === 'file') && typeof payload.key === 'string') {
        currentLearn = { mode: payload.mode, key: payload.key };
        current = '';
        tab = 'learn';
        learnMode = payload.mode === 'file' ? 'files' : 'days';
        if (payload.mode === 'file') closedSet.delete(`lg:${groupOfTarget(payload.key)}`);
        persist();
        B.render();
        scrollActiveIntoView();
      }
    });
  }

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(([, saved]) => {
    tab = saved.tab === 'learn' ? 'learn' : 'bank';
    learnMode = saved.learnMode === 'files' ? 'files' : 'days';
    bankGroup = typeof saved.bankGroup === 'string' ? saved.bankGroup : '';
    learnGroup = typeof saved.learnGroup === 'string' ? saved.learnGroup : '';
    const legacyGroup = typeof saved.group === 'string' ? saved.group : '';
    if (legacyGroup && !bankGroup && !learnGroup) {
      if (tab === 'learn') learnGroup = legacyGroup;
      else bankGroup = legacyGroup;
    }
    q = typeof saved.q === 'string' ? saved.q : '';
    current = typeof saved.current === 'string' ? saved.current : '';
    showDead = saved.showDead === true;
    currentLearn = saved.currentLearn && (saved.currentLearn.mode === 'day' || saved.currentLearn.mode === 'file') && typeof saved.currentLearn.key === 'string'
      ? { mode: saved.currentLearn.mode, key: saved.currentLearn.key }
      : null;
    openSet.clear();
    if (Array.isArray(saved.open)) for (const k of saved.open) if (typeof k === 'string') openSet.add(k);
    closedSet.clear();
    if (Array.isArray(saved.lclosed)) for (const k of saved.lclosed) if (typeof k === 'string') closedSet.add(k);
    B.render();
    if (typeof saved.scroll === 'number' && saved.scroll > 0 && $('#slist')) $('#slist').scrollTop = saved.scroll;
    return B.refresh(true);
  });
})();
