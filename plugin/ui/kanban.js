(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { esc, plain, S, STATE } = B;

  const rail = /** @type {Record<string, boolean>} */ ({});
  const shut = new Set();
  const kidOpen = new Set();
  B.pending = new Map();
  B.shut = shut;
  B.rail = rail;
  B.kidOpen = kidOpen;

  /** @param {{ project: string, id: string }} t */
  const refOf = t => B.ref(t.project, t.id);
  /** @param {string} st */
  const laneCards = st => B.data.cards.map(laneOf).filter((/** @type {import('../protocol.ts').KanbanCard} */ c) => c.lane === st);
  /** @param {import('../protocol.ts').KanbanCard} c */
  const laneOf = c => (B.pending.has(refOf(c)) ? { ...c, lane: B.pending.get(refOf(c)), pend: true } : c);
  /** @param {string} st */
  const total = st => (st === 'done' ? B.data.done.reduce((/** @type {number} */ n, /** @type {import('../protocol.ts').DoneSection} */ s) => n + s.total, 0) : laneCards(st).length);
  /** @param {string} st */
  const isRail = st => rail[st] ?? !total(st);
  B.isRail = isRail;

  /** @param {number} k @param {number} n */
  const bar = (k, n) => `<span class="pb num${k === n ? ' full' : ''}" role="img" aria-label="${k}/${n} ticket con xong" title="${k}/${n} ticket con xong"><span class="sg2">${n <= 12 ? Array.from({ length: n }, (_, i) => `<i class="${i < k ? 'y' : ''}"></i>`).join('') : `<i class="w" style="--w:${(k / n) * 100}%"></i>`}</span><b>${k}/${n}</b></span>`;

  /** @param {import('../protocol.ts').KanbanCard} t @param {boolean} showRepo */
  function card(t, showRepo) {
    const kids = t.kids || [], done = kids.filter((/** @type {import('../protocol.ts').CardKid} */ k) => k.done).length;
    const ref = refOf(t), open = kidOpen.has(ref), me = t.family === t.id;
    const sel = S.t && B.ref(S.t.project, S.t.id) === ref;
    const age = t.date ? B.age(B.dateMs(t.date)) : B.age(t.changedMs);
    const repo = showRepo && !S.r.startsWith('r:');
    const pr = typeof t.pr === 'number';
    const todo = t.todoTotal && !kids.length;
    const foot = repo || pr || todo;
    return `<div class="card${B.hc(t.family)}${me ? ' par' : ''}${sel ? ' on' : ''}${t.pend ? ' pend' : ''}"${B.hs(t.family, t.familyColor)} tabindex="0" role="button" draggable="true" data-t="${esc(ref)}" data-lane="${esc(t.lane)}">`
      + `<div class="m num">${t.key ? `<b class="key" title="${esc(t.key)}">${esc(t.key)}</b>` : ''}${B.kindTag(t.kind)}<span class="sp"></span><span>${esc(age)}</span></div>`
      + `<div class="t">${plain(t.title)}</div>`
      + (t.parent ? `<button class="pchip" data-pa="${esc(t.parent)}" title="Chỉ xem ticket cha này và các con">Thuộc ${esc(t.parentLabel || t.parent)}</button>` : '')
      + (t.waitsOn ? `<div class="w" title="${esc(t.waitsOn)}">Chờ: ${plain(t.waitsOn)}</div>` : '')
      + (foot ? `<div class="ft num">${repo ? `<span class="rp el" title="${esc(t.project)}">${esc(t.project)}</span>` : ''}<span class="sp"></span>${pr ? `<span class="pr" title="PR #${t.pr}${B.prState(t.prState)}">${B.PRI}#${t.pr}${B.prState(t.prState)}</span>` : ''}${todo ? `<span class="td" title="Todo">${t.todoDone}/${t.todoTotal}</span>` : ''}</div>` : '')
      + (kids.length ? `<button class="kidb num" data-kid="${esc(ref)}" aria-expanded="${open}" title="Xem ticket con">${B.car(open)}${bar(done, kids.length)}</button>${open ? `<ul class="kl">${kids.map((/** @type {import('../protocol.ts').CardKid} */ k) => `<li><i>${k.done ? '✓' : '○'}</i><span>${esc(k.key)} ${plain(k.title)}</span></li>`).join('')}</ul>` : ''}` : '')
      + '</div>';
  }

  /** @param {string} st */
  function colHead(st) {
    const r = isRail(st);
    return `<button class="colh" data-rail="${st}" aria-expanded="${!r}" title="${r ? 'Mở cột' : 'Thu cột'} ${STATE[st]}"><span class="st-dot"></span><span class="nm">${STATE[st]}</span><span class="num">${total(st)}</span></button>`;
  }

  /** @param {import('../protocol.ts').KanbanCard[]} cards */
  function byRepo(cards) {
    const counts = new Map();
    for (const c of cards) counts.set(c.project, (counts.get(c.project) || 0) + 1);
    return [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a)).flatMap(p => cards.filter(c => c.project === p));
  }

  /** @param {string} st @param {string} g @param {import('../protocol.ts').KanbanCard[]} cards */
  function groupBox(st, g, cards) {
    const key = `${st}/${g}`, open = !shut.has(key);
    return `<div class="gb"><button class="gbh" data-shut="${esc(key)}" aria-expanded="${open}">${B.car(open)}<span class="el">${esc(B.gLabel(g))}</span><span class="num">${cards.length}</span></button>${open ? cards.map(c => card(c, true)).join('') : ''}</div>`;
  }

  /** @param {string} st */
  function openBody(st) {
    const cards = laneCards(st);
    return B.data.groups.map((/** @type {import('../protocol.ts').BoardPickerGroup} */ g) => ({ g: g.name, list: byRepo(cards.filter((/** @type {import('../protocol.ts').KanbanCard} */ c) => c.group === g.name)) })).filter((/** @type {any} */ x) => x.list.length)
      .map((/** @type {any} */ x) => groupBox(st, x.g, x.list)).join('');
  }

  function doneBody() {
    return B.data.done.filter((/** @type {import('../protocol.ts').DoneSection} */ s) => s.total).map((/** @type {import('../protocol.ts').DoneSection} */ s) => {
      const key = `done/${s.group}`, open = !shut.has(key), left = s.total - s.items.length;
      const items = s.items.map((/** @type {import('../protocol.ts').DoneItem} */ d) => card({ ...d, lane: 'done', group: s.group }, true)).join('');
      const more = left > 0 ? `<button class="more num" data-more="${esc(s.group)}">Xem thêm, còn ${left}</button>` : '';
      return `<div class="gb"><button class="gbh" data-shut="${esc(key)}" aria-expanded="${open}">${B.car(open)}<span class="el">${esc(B.gLabel(s.group))}</span><span class="num">${s.total}</span></button>${open ? items + more : ''}</div>`;
    }).join('');
  }

  function banner() {
    const color = (B.data.cards.find((/** @type {import('../protocol.ts').KanbanCard} */ c) => c.family === S.pa) || {}).familyColor || '';
    const parent = S.pa ? `<div class="fb"><button class="pchip hued"${B.hs(S.pa, color)} data-pa="">Đang xem ticket cha ${esc(B.data.parentLabel || S.pa)} và các con. Bỏ lọc</button></div>` : '';
    const empty = !B.data.cards.length && !B.data.done.some((/** @type {import('../protocol.ts').DoneSection} */ s) => s.total);
    const none = empty ? `<p class="none">${S.q ? `Không có ticket nào khớp “${esc(S.q)}”.` : 'Chưa có ticket mở ở đây. Chọn nhóm khác, hoặc mở cột Done để xem việc đã xong.'}</p>` : '';
    return parent + none;
  }

  B.kanbanHtml = () => banner() + `<div class="cols">${B.COLS.map((/** @type {string} */ st) => {
    const r = isRail(st);
    const body = r ? '' : `<div class="in">${st === 'done' ? doneBody() : openBody(st)}</div>`;
    return `<section class="col ${st} ${r ? 'rail' : ''}" data-st="${st}">${colHead(st)}${body}</section>`;
  }).join('')}</div>`;

  B.kanbanScrollers = ['.cols', ...B.COLS.map((/** @type {string} */ st) => `.col.${st} .in`)];

  /** @param {string} ref */
  B.cardByRef = ref => {
    const open = B.data.cards.find((/** @type {import('../protocol.ts').KanbanCard} */ c) => refOf(c) === ref);
    if (open) return open;
    for (const s of B.data.done) { const d = s.items.find((/** @type {import('../protocol.ts').DoneItem} */ x) => refOf(x) === ref); if (d) return { ...d, lane: 'done' }; }
    return null;
  };

  B.collapseAll = () => {
    if (shut.size) { shut.clear(); return; }
    for (const c of B.data.cards) shut.add(`${c.lane}/${c.group}`);
    for (const s of B.data.done) shut.add(`done/${s.group}`);
  };
})();
