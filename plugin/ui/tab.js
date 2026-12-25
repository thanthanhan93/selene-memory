(() => {
  const B = /** @type {any} */ (window).Bank;
  const { S, $, esc } = B;
  const RETRY_MS = 5000;
  const THEMES = [['indigo', 'Indigo'], ['light', 'Sáng'], ['dark', 'Tối'], ['terminal', 'Terminal'], ['orca', 'Theo Orca']];

  B.data = { cards: [], done: [], groups: [], total: 0, lanes: [], keys: {}, parentLabel: '' };
  B.views = { kanban: { name: 'Kanban', html: () => B.kanbanHtml(), scrollers: () => B.kanbanScrollers }, bank: B.bankView };
  B.draws = 0;
  let rev = '', pollMs = 0, timer = 0, loaded = false, busy = false, theme = 'indigo';

  const view = () => B.views[S.v] || B.views.kanban;

  /** @param {string} t */
  function setTheme(t, quiet = false) {
    theme = THEMES.some(x => x[0] === t) ? t : 'indigo';
    document.documentElement.dataset.theme = theme;
    if (!quiet && B.bridge.storage) B.bridge.storage.set('theme', theme).catch(() => {});
  }

  function drawChrome() {
    $('#tabs').innerHTML = Object.entries(B.views).map(([v, x]) => `<button data-v="${v}"${S.v === v ? ' aria-current="page"' : ''}>${esc(/** @type {any} */ (x).name)}</button>`).join('');
    $('#q').placeholder = view().placeholder || 'Tìm ticket';
    if ($('#q').value !== S.q) $('#q').value = S.q;
    $('#fold').hidden = S.v !== 'kanban';
    $('#fold').textContent = B.shut.size ? 'Mở hết' : 'Thu hết';
    $('#thmm').innerHTML = THEMES.map(([k, n]) => `<button role="menuitemradio" aria-checked="${k === theme}" data-th="${k}"><i class="sw-${k}"></i>${n}</button>`).join('');
    document.title = `${view().name} | Bank`;
  }

  /** @param {HTMLElement} main */
  function scrollState(main) {
    return view().scrollers().map((/** @type {string} */ s) => { const e = main.querySelector(s); return e && [e.scrollTop, e.scrollLeft]; });
  }

  B.render = () => {
    if (B.dragging) { B.dirty = true; return; }
    B.dirty = false;
    const main = $('#main');
    const key = S.v;
    const pos = main.dataset.view === key ? scrollState(main) : [];
    const sel = main.dataset.view === key ? view().scrollers() : [];
    drawChrome();
    B.drawPicker();
    main.className = 'kb';
    main.innerHTML = view().html();
    main.dataset.view = key;
    sel.forEach((/** @type {string} */ s, /** @type {number} */ i) => { const e = main.querySelector(s); if (e && pos[i]) [e.scrollTop, e.scrollLeft] = pos[i]; });
    B.renderPanel();
    B.draws++;
  };

  function request() {
    return { rev, scope: S.r, parent: S.pa, q: S.v === 'kanban' ? S.q : '', doneMore: S.doneMore };
  }

  B.refresh = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const out = await B.request('board', { ...request(), rev: force ? '' : rev });
      if (out.schema !== undefined && out.schema !== B.SCHEMA) throw Object.assign(new Error('Tab và worker khác phiên bản. Nạp lại plugin.'), { code: 'schema' });
      let changed = false;
      if (!out.unchanged) {
        rev = out.rev;
        pollMs = out.pollMs;
        B.data = out;
        B.refs.keys = out.keys;
        loaded = true;
        changed = true;
      }
      if (await B.refreshBank(force)) changed = true;
      if (changed) {
        B.render();
        if (S.t || (S.f && S.f.kind === 'file')) await B.loadPanel().catch((/** @type {any} */ e) => { if (e && e.code === 'invalid_params') B.closePanel(); else throw e; });
      }
      B.clearFail();
    } catch (e) { B.fail(e); } finally { busy = false; }
    schedule();
  };

  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(() => B.refresh(), pollMs || RETRY_MS);
  }
  B.reload = () => { rev = ''; return B.refresh(true); };
  B.loaded = () => loaded;

  /** @param {boolean} o */
  const themeMenu = o => { $('#thmm').hidden = !o; $('#thm').setAttribute('aria-expanded', String(o)); if (o) $('#thmm [aria-checked=true]').focus(); };

  let typing = 0;
  document.addEventListener('input', (/** @type {any} */ e) => {
    if (e.target.id === 'pkq') { B.pickerFilter(e.target.value); return; }
    if (e.target.id === 'q') {
      S.q = e.target.value;
      S.doneMore = 0;
      clearTimeout(typing);
      typing = window.setTimeout(() => B.reload(), 150);
    }
  });

  document.addEventListener('pointerdown', (/** @type {any} */ e) => {
    if (!$('#thmm').hidden && !e.target.closest('#thmm,#thm')) themeMenu(false);
    if (B.pickerShown() && !e.target.closest('#pk,#pick')) B.showPicker(false);
  });

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (!$('#thmm').hidden) {
      if (e.key === 'Escape') { themeMenu(false); $('#thm').focus(); return; }
      if (/^Arrow(Up|Down)$/.test(e.key)) {
        e.preventDefault();
        const l = /** @type {any[]} */ ([...document.querySelectorAll('#thmm button')]);
        l[(l.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : l.length - 1)) % l.length].focus();
        return;
      }
    }
    if (e.key === 'Escape' && B.pickerShown()) { B.showPicker(false); $('#pick').focus(); return; }
    if (B.pickerShown() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const l = /** @type {any[]} */ ([...document.querySelectorAll('#pkl .pi')]), i = l.indexOf(document.activeElement);
      e.preventDefault();
      l[Math.max(0, Math.min(l.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
      return;
    }
    if (e.key === 'Enter' && e.target.id === 'pkq') { B.pickerFirstMatch()?.click(); return; }
    if (e.key === 'Escape' && (S.t || S.f)) { B.closePanel(); B.render(); return; }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.card')) { e.preventDefault(); e.target.click(); }
  });

  /** @param {string} scope */
  function pick(scope) {
    S.r = scope;
    S.pa = '';
    S.doneMore = 0;
    B.pickerClear();
    if (B.pickerShown()) { B.showPicker(false); $('#pick').focus(); }
    return B.reload();
  }

  const flip = (/** @type {Set<string>} */ set, /** @type {string} */ k) => (set.has(k) ? set.delete(k) : set.add(k));

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('button,a[href],[data-t],.col.rail');
    if (!b) return;
    const d = b.dataset;
    if ('kid' in d) { flip(B.kidOpen, d.kid); B.render(); }
    else if ('more' in d) { S.doneMore += 20; B.reload(); }
    else if ('rail' in d || b.matches('.col.rail')) { const st = d.rail || d.st; B.rail[st] = !B.isRail(st); B.render(); }
    else if ('shut' in d) { flip(B.shut, d.shut); B.render(); }
    else if ('tk' in d) { B.openTicket(d.tk).catch(B.fail); B.render(); }
    else if ('t' in d && !b.matches('button')) { const same = S.t && B.ref(S.t.project, S.t.id) === d.t && !b.closest('#panel'); if (same) { B.closePanel(); B.render(); } else B.openTicket(d.t).then(B.render).catch(B.fail); }
    else if ('log' in d) B.openLog(d.log).catch(B.fail);
    else if ('backt' in d) B.backToTicket().catch(B.fail);
    else if (b.id === 'thm') themeMenu($('#thmm').hidden);
    else if ('th' in d) { setTheme(d.th); themeMenu(false); B.render(); $('#thm').focus(); }
    else if (b.id === 'pick') { if (!B.pickerPinned() || !$('#pk').offsetWidth) B.showPicker(!B.pickerShown()); }
    else if (b.id === 'pin') { B.togglePin(); B.render(); }
    else if ('pkg' in d) B.togglePickerGroup(d.pkg);
    else if ('r' in d) pick(d.r);
    else if ('pa' in d) { S.pa = d.pa; if (d.pa) S.r = ''; S.doneMore = 0; B.reload(); }
    else if ('full' in d) { S.full = !S.full; B.renderPanel(); }
    else if (b.matches('a[href^="http"]')) { if (B.bridge.shell) { e.preventDefault(); B.bridge.shell.openExternal(b.href).catch(() => {}); } }
    else if ('v' in d) { S.v = d.v; S.q = ''; B.closePanel(); B.render(); }
    else if ('close' in d) { B.closePanel(); B.render(); }
    else if ('undo' in d) { if (B.undo) B.undo(); B.hideToast(); }
    else if (b.id === 'fold') { B.collapseAll(); B.render(); }
  });

  setTheme('indigo', true);
  if (B.bridge.storage) B.bridge.storage.get('theme').then((/** @type {string | null} */ t) => { if (t) { setTheme(t, true); if (loaded) B.render(); } }).catch(() => {});
  if (B.bridge.document) B.bridge.document.get().catch(() => {});
  B.render();
  B.refresh(true);
})();
