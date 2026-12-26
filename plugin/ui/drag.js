(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { STATE, esc } = B;
  const DONE_NOTE = 'Không kéo ticket vào hoặc ra khỏi Done: đóng ticket cần PR đã merge hoặc bằng chứng.';
  let dragged = '';
  B.dragging = false;
  B.dirty = false;

  /** @param {string} ref @param {string} status */
  async function ask(ref, status) {
    const { project, id } = B.unref(ref);
    const out = /** @type {import('../protocol.ts').MoveResponse} */ (await B.request('move', { project, id, status }));
    if (!out.ok) throw new Error(out.message);
    return out;
  }

  /** @param {string} ref @param {string} to */
  B.moveCard = async (ref, to) => {
    const card = B.cardByRef(ref);
    if (!card || card.lane === to) { B.renderPanel(true); return; }
    if (to === 'done' || card.lane === 'done') { B.toast(DONE_NOTE); B.renderPanel(true); return; }
    const from = card.lane;
    B.pending.set(ref, to);
    B.rail[to] ??= false;
    B.render();
    try {
      await ask(ref, to);
      B.toast(`${card.key || card.title}: ${STATE[from]} sang ${STATE[to]}.`, () => { B.moveCard(ref, from); });
    } catch (e) {
      B.pending.delete(ref);
      B.render();
      B.renderPanel(true);
      B.toast(`${card.key || card.title}: không đổi được. ${e && /** @type {Error} */ (e).message ? /** @type {Error} */ (e).message : e}`);
      return;
    }
    await B.reload();
    B.pending.delete(ref);
    B.render();
  };

  const colOf = (/** @type {any} */ e) => e.target.closest && e.target.closest('.col[data-st]');
  const clearMarks = () => document.querySelectorAll('.drop,.drag').forEach(x => x.classList.remove('drop', 'drag'));

  document.addEventListener('dragstart', (/** @type {any} */ e) => {
    const c = e.target.closest && e.target.closest('.card');
    if (!c) return;
    dragged = c.dataset.t;
    B.dragging = true;
    e.dataTransfer.setData('text/plain', dragged);
    e.dataTransfer.effectAllowed = 'move';
    c.classList.add('drag');
  });

  document.addEventListener('dragover', (/** @type {any} */ e) => {
    const col = colOf(e);
    if (!dragged || !col) return;
    e.preventDefault();
    document.querySelectorAll('.drop').forEach(x => x !== col && x.classList.remove('drop'));
    col.classList.add('drop');
    const area = B.$('.cols');
    if (area) {
      const r = area.getBoundingClientRect();
      if (e.clientX > r.right - 50) area.scrollLeft += 14;
      else if (e.clientX < r.left + 50) area.scrollLeft -= 14;
    }
  });

  document.addEventListener('drop', (/** @type {any} */ e) => {
    const col = colOf(e);
    if (!dragged || !col) return;
    e.preventDefault();
    const ref = dragged;
    dragged = '';
    B.dragging = false;
    clearMarks();
    B.moveCard(ref, col.dataset.st);
  });

  document.addEventListener('dragend', () => {
    dragged = '';
    B.dragging = false;
    clearMarks();
    if (B.dirty) B.render();
  });

  document.addEventListener('change', (/** @type {any} */ e) => {
    if (e.target.dataset && e.target.dataset.move) B.moveCard(e.target.dataset.move, e.target.value);
  });

  /** @param {any} t */
  B.statusControl = t => {
    const opts = B.COLS.map((/** @type {string} */ s) => `<option value="${s}"${s === t.lane ? ' selected' : ''}${s === 'done' && t.lane !== 'done' ? ' disabled' : ''}>${esc(STATE[s])}</option>`).join('');
    return `<select data-move="${esc(B.ref(t.project, t.id))}" aria-label="Trạng thái"${t.done ? ' disabled' : ''}>${opts}</select>`;
  };
})();
