(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { esc, plain, S } = B;
  const folds = new Set();
  B.panelData = null;

  /** @param {string} s */
  const I = s => B.inline(s, '');
  /** @param {import('../protocol.ts').TicketComment} c */
  const isResult = c => /^(result|done|merged|xong|kết quả|kq)\b/i.test(c.t);
  /** @param {import('../protocol.ts').TicketComment} c */
  const isOwn = c => /^(user|owner)$/i.test(c.w) && !isResult(c);

  /** @param {string} key @param {boolean} dflt */
  const foldOpen = (key, dflt) => (folds.has(`+${key}`) ? true : folds.has(`-${key}`) ? false : dflt);
  B.setFold = (/** @type {string} */ key, /** @type {boolean} */ open) => { folds.delete(`+${key}`); folds.delete(`-${key}`); folds.add(`${open ? '+' : '-'}${key}`); };

  /** @param {import('../protocol.ts').TicketTodo} x */
  function todo(x) {
    const m = /^([\s\S]*?)[;.]?\s*((?:Check|Tests?):[\s\S]*)$/.exec(x.text);
    return `<div class="tdi ${x.on ? 'on' : ''}">${B.box(x.on)}<div><div>${I(m ? m[1] : x.text)}</div>${m ? `<div class="chk">${I(m[2])}</div>` : ''}</div></div>`;
  }

  /** @param {import('../protocol.ts').TicketComment} c */
  function comment(c) {
    return `<div class="cm ${isOwn(c) ? 'own' : ''}"><div class="cmh"><time class="num">${esc(c.h || '')}</time><b class="who">${esc(c.w)}</b>${isResult(c) ? '<span class="kd k-res">kết quả</span>' : ''}</div><p>${I(c.t)}</p></div>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function parentCrumb(t) {
    if (!t.parent) return '';
    const label = esc(`${t.parent.key || ''} ${t.parent.title}`.trim());
    return `<p class="crumb">Thuộc <button class="pchip" data-tk="${esc(B.ref(t.project, t.parent.id))}">${label}</button></p>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function fields(t) {
    const fd = (/** @type {string} */ n, /** @type {string} */ v) => (v ? `<div><dt>${n}</dt><dd>${v}</dd></div>` : '');
    const ago = t.done ? B.dm(t.doneDate) : (B.age(t.changedMs) || '');
    return `<dl class="fd num"><div><dt>Trạng thái</dt><dd class="${esc(t.lane)}"><i class="st-dot"></i>${B.statusControl(t)}</dd></div>${fd('Nhóm', esc(B.gLabel(t.group)))}${fd('Repo', esc(t.project))}${fd('Người làm', esc(t.assignee || 'chưa có'))}${fd('Tạo', esc(B.dm(t.created)))}${fd(t.done ? 'Xong' : 'Cập nhật', esc(ago))}</dl>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t @param {import('../protocol.ts').TicketComment | undefined} own */
  function boxes(t, own) {
    return (t.waitsOn ? `<div class="bx bw"><b>Đang chờ</b><p>${I(t.waitsOn)}</p></div>` : '')
      + (t.intent ? `<div class="bx bi"><b>Mục đích</b><p>${I(t.intent)}</p></div>` : '')
      + (own ? `<div class="bx bo"><b>Lời user gần nhất <span class="num soft">${esc(B.dm(own.d))} ${esc(own.h || '')}</span></b><p class="clp">${I(own.t)}</p></div>` : '');
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function kidsSection(t) {
    if (!t.kids.length) return '';
    const done = t.kids.filter((/** @type {import('../protocol.ts').TicketKid} */ k) => k.done).length;
    return `<section class="sec"><h2>Ticket con <span class="num soft">${done}/${t.kids.length} xong</span></h2>${t.kids.map((/** @type {import('../protocol.ts').TicketKid} */ k) => `<button class="ch" data-tk="${esc(B.ref(t.project, k.id))}"><span class="kd ${k.done ? 'k-ok' : 'k-op'}">${k.done ? 'xong' : 'mở'}</span><b class="num">${esc(k.key)}</b><span>${plain(k.title)}</span></button>`).join('')}</section>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function todoSection(t) {
    const open = t.todos.filter((/** @type {import('../protocol.ts').TicketTodo} */ x) => !x.on), closed = t.todos.filter((/** @type {import('../protocol.ts').TicketTodo} */ x) => x.on);
    const head = t.todos.length ? `<span class="bar"><i style="width:${(closed.length / t.todos.length) * 100}%"></i></span><span class="num soft">${closed.length}/${t.todos.length}</span>` : '<span class="soft">chưa có</span>';
    const fold = closed.length ? `<details class="fold" data-fold="todo-done"${foldOpen('todo-done', !open.length) ? ' open' : ''}><summary class="num">${closed.length} việc đã xong</summary>${closed.map(todo).join('')}</details>` : '';
    return `<section class="sec"><h2>Todo ${head}</h2>${open.map(todo).join('')}${fold}</section>`;
  }

  /** @param {import('../protocol.ts').TicketComment[]} rv */
  function commentsSection(rv) {
    if (!rv.length) return '';
    const days = [...new Set(rv.map(c => c.d))];
    return `<section class="sec"><h2>Trao đổi <span class="num soft">${rv.length}, mới trước</span></h2>${days.map(d => `<div class="day num">${esc(B.dm(d))}</div><div class="tl">${rv.filter(c => c.d === d).map(comment).join('')}</div>`).join('')}</section>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function logsSection(t) {
    if (!t.logs.length) return '';
    const label = (/** @type {string} */ n) => { const b = n.replace(/^.*\//, '').replace(/\.md$/, ''); return `${b.slice(8, 10)}/${b.slice(5, 7)} ${b.slice(16)}`; };
    return `<section class="sec"><details class="fold" data-fold="logs"${foldOpen('logs', false) ? ' open' : ''}><summary class="num">Nhật ký phiên (${t.logs.length})</summary>${t.logs.map((/** @type {import('../protocol.ts').TicketLogRef} */ l) => `<button class="lnk num" data-log="${esc(`${t.project}|${l.name}`)}">${esc(label(l.name))}</button>`).join('')}</details></section>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function prSection(t) {
    if (typeof t.pr !== 'number') return '';
    return `<section class="sec"><h2>PR</h2><div class="prr"><span class="pr num">${B.PRI}#${t.pr}</span><div><p>${t.prState ? esc(t.prState.toLowerCase()) : 'chưa rõ trạng thái'}</p></div></div></section>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  function notesSection(t) {
    if (!t.notes) return '';
    return `<section class="sec"><details class="fold" data-fold="notes"${foldOpen('notes', !t.todos.length) ? ' open' : ''}><summary>Ghi chú</summary><div class="md">${B.md(t.notes, '')}</div>${t.truncated ? '<p class="none">Ghi chú dài, đã cắt bớt.</p>' : ''}</details></section>`;
  }

  /** @param {{ key: string, kind: string }} t */
  function bar(t) {
    return `<div class="pbar"><b class="key num">${esc(t.key || 'Chưa có mã')}</b>${B.kindTag(t.kind)}<span class="sp"></span><button class="btn" data-full>${S.full ? 'Thu lại' : 'Mở rộng'}</button><button class="btn" data-close>${S.full ? 'Về bảng' : 'Đóng'}</button></div>`;
  }

  /** @param {import('../protocol.ts').TicketResponse} t */
  B.ticketHtml = t => {
    const rv = [...t.comments].reverse(), own = rv.find(isOwn);
    return `<div class="tk${B.hc(t.family)}"${B.hs(t.family, t.familyColor)}>${bar(t)}<div class="pin"><h1>${I(t.title)}</h1>${parentCrumb(t)}`
      + `<div class="tg">${fields(t)}<div class="tm">${boxes(t, own)}${prSection(t)}${kidsSection(t)}${todoSection(t)}${commentsSection(rv)}${logsSection(t)}${notesSection(t)}</div></div></div></div>`;
  };

  /** @param {import('../protocol.ts').LogResponse} f */
  B.logHtml = f => `<div class="pbar"><button class="btn" data-backt>Về ticket</button><span class="sp"></span><button class="btn" data-close>Đóng</button></div><div class="pin"><p class="path">${esc(`${f.project}/log/${f.name}`)}</p><div class="md">${B.md(f.text, '')}</div>${f.truncated ? '<p class="none">Nhật ký dài, đã cắt bớt.</p>' : ''}</div>`;

  /** @param {{ kind: 'log', log: import('../protocol.ts').LogResponse } | { kind: 'file', file: import('../protocol.ts').FileResponse } | { kind: 'ticket', ticket: import('../protocol.ts').TicketResponse } | null} data */
  function panelBody(data) {
    if (!data) return '';
    return data.kind === 'log' ? B.logHtml(data.log) : data.kind === 'file' ? B.fileHtml(data.file) : B.ticketHtml(data.ticket);
  }

  let lastHtml = '';
  B.renderPanel = (/** @type {boolean} */ force = false) => {
    const P = B.$('#panel');
    const on = !!(S.t || S.f) && !!B.panelData;
    P.classList.toggle('full', S.full);
    P.style.top = `${B.$('#top').offsetHeight}px`;
    P.classList.toggle('open', on);
    const html = on ? panelBody(B.panelData) : '';
    if (html === lastHtml && !force) return;
    const keep = P.scrollTop, same = on && B.panelData.stamp === B.panelStamp;
    P.innerHTML = html;
    P.scrollTop = same ? keep : 0;
    B.panelStamp = on ? B.panelData.stamp : '';
    lastHtml = html;
  };

  B.panelStamp = '';
  B.closePanel = () => { S.t = null; S.f = null; B.panelData = null; S.full = false; B.renderPanel(); };

  /** @param {string} ref */
  B.openTicket = async ref => {
    const { project, id } = B.unref(ref);
    S.t = { project, id };
    S.f = null;
    await B.loadPanel();
  };

  B.loadPanel = async () => {
    if (S.f && S.f.kind === 'file') {
      const want = S.f;
      const file = /** @type {import('../protocol.ts').FileResponse} */ (await B.request('file', { path: want.path }));
      if (S.f === want) B.panelData = { kind: 'file', file, stamp: `f:${want.path}` };
      B.renderPanel();
      return;
    }
    if (!S.t) return;
    const want = S.t;
    if (S.f && S.f.kind === 'log') {
      const log = /** @type {import('../protocol.ts').LogResponse} */ (await B.request('log', { project: S.f.project, name: S.f.name }));
      if (S.f) B.panelData = { kind: 'log', log, stamp: `log:${S.f.project}/${S.f.name}` };
    } else {
      const ticket = /** @type {import('../protocol.ts').TicketResponse} */ (await B.request('ticket', want));
      if (S.t === want) B.panelData = { kind: 'ticket', ticket, stamp: `t:${B.ref(want.project, want.id)}` };
    }
    B.renderPanel();
  };

  /** @param {string} spec */
  B.openLog = async spec => {
    const [project, name] = spec.split('|');
    S.f = { kind: 'log', project, name };
    await B.loadPanel();
  };
  B.backToTicket = async () => { S.f = null; await B.loadPanel(); };

  document.addEventListener('toggle', (/** @type {any} */ e) => {
    const d = e.target;
    if (d && d.dataset && d.dataset.fold) B.setFold(d.dataset.fold, d.open);
  }, true);
})();
