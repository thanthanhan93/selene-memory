(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { S, $ } = B;
  const RETRY_MS = 5000;
  const DEFAULTS = {
    scope: '',
    parent: '',
    q: '',
    rail: /** @type {Record<string, boolean>} */ ({}),
    shut: /** @type {string[]} */ ([]),
    kidOpen: /** @type {string[]} */ ([]),
    pinned: false,
    ticket: /** @type {{ project: string, id: string } | null} */ (null),
    log: /** @type {{ project: string, name: string } | null} */ (null),
    full: false,
    scroll: /** @type {Record<string, [number, number]>} */ ({}),
  };

  const store = B.stateStore('state:kanban', DEFAULTS);
  B.data = { cards: [], done: [], groups: [], total: 0, lanes: [], keys: {}, parentLabel: '' };
  B.draws = 0;
  let bankFiles = /** @type {any[]} */ ([]);
  let bankRev = '';
  let rev = '', pollMs = 0, timer = 0, loaded = false, busy = false, restoredScroll = false;

  B.refs.file = B.fileRefResolver(() => bankFiles);

  function readScrolls() {
    if (!restoredScroll) return store.get().scroll || {};
    /** @type {Record<string, [number, number]>} */
    const out = {};
    const main = $('#main');
    if (!main || typeof main.querySelector !== 'function') return out;
    for (const s of B.kanbanScrollers) {
      const e = main.querySelector(s);
      if (e) out[s] = [e.scrollTop || 0, e.scrollLeft || 0];
    }
    return out;
  }

  /** @param {Record<string, [number, number]>} saved */
  function applyScrolls(saved) {
    const main = $('#main');
    if (!main || !saved || typeof main.querySelector !== 'function') return;
    for (const s of B.kanbanScrollers) {
      const e = main.querySelector(s);
      const pos = saved[s];
      if (e && Array.isArray(pos)) { e.scrollTop = pos[0] || 0; e.scrollLeft = pos[1] || 0; }
    }
  }

  /** @param {boolean} [debounce] */
  const persist = (debounce = false) => store.save({
    scope: S.r,
    parent: S.pa,
    q: S.q,
    rail: { ...B.rail },
    shut: [...B.shut],
    kidOpen: [...B.kidOpen],
    pinned: B.pickerPinned(),
    ticket: S.t ? { project: S.t.project, id: S.t.id } : null,
    log: S.f && S.f.kind === 'log' ? { project: S.f.project, name: S.f.name } : null,
    full: !!S.full,
    scroll: readScrolls(),
  }, debounce);

  function drawChrome() {
    if ($('#q').value !== S.q) $('#q').value = S.q;
    $('#fold').hidden = false;
    $('#fold').textContent = B.shut.size ? 'Mở hết' : 'Thu hết';
    B.renderThemeMenu();
    document.title = 'Kanban | Bank';
  }

  B.render = () => {
    if (B.dragging) { B.dirty = true; return; }
    B.dirty = false;
    const main = $('#main');
    const keep = loaded && main.dataset.view === 'kanban' ? readScrolls() : null;
    drawChrome();
    B.drawPicker();
    main.className = 'kb';
    main.innerHTML = B.kanbanHtml();
    B.renderPanel();
    if (loaded) {
      main.dataset.view = 'kanban';
      if (keep) applyScrolls(keep);
      else if (!restoredScroll) { applyScrolls(store.get().scroll); restoredScroll = true; }
    }
    B.draws++;
  };

  /** @returns {import('../protocol.ts').BoardRequest} */
  function request() {
    return { rev, scope: S.r, parent: S.pa, q: S.q, doneMore: S.doneMore };
  }

  async function refreshFileRefs() {
    const out = /** @type {import('../protocol.ts').FilesResponse | null} */ (await B.request('files', { rev: bankRev }).catch(() => null));
    if (out && !out.unchanged && Array.isArray(/** @type {import('../protocol.ts').FilesView} */ (out).files)) {
      bankRev = /** @type {import('../protocol.ts').FilesView} */ (out).rev;
      bankFiles = /** @type {import('../protocol.ts').FilesView} */ (out).files;
    }
  }

  B.refresh = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const out = /** @type {import('../protocol.ts').BoardResponse} */ (await B.request('board', { ...request(), rev: force ? '' : rev }));
      const schema = /** @type {{ schema?: number }} */ (out).schema;
      if (schema !== undefined && schema !== B.SCHEMA) throw Object.assign(new Error('Tab và worker khác phiên bản. Nạp lại plugin.'), { code: 'schema' });
      let changed = false;
      if (!out.unchanged) {
        rev = /** @type {import('../protocol.ts').BoardView} */ (out).rev;
        pollMs = /** @type {import('../protocol.ts').BoardView} */ (out).pollMs;
        B.data = out;
        B.refs.keys = /** @type {import('../protocol.ts').BoardView} */ (out).keys;
        loaded = true;
        changed = true;
        if (S.r && !scopeExists(S.r, /** @type {import('../protocol.ts').BoardView} */ (out).groups)) {
          S.r = '';
          persist();
          busy = false;
          return B.refresh(true);
        }
      }
      await refreshFileRefs();
      if (changed) {
        let panelErr = null;
        if (S.t) {
          await B.loadPanel().catch((/** @type {any} */ e) => {
            if (e && e.code === 'invalid_params') {
              B.closePanel();
              persist();
            } else {
              panelErr = e;
            }
          });
        }
        B.render();
        if (panelErr) throw panelErr;
      }
      B.clearFail();
    } catch (e) { B.fail(e); } finally { busy = false; }
    schedule();
  };

  /** @param {string} scope @param {import('../protocol.ts').BoardPickerGroup[]} groups */
  function scopeExists(scope, groups) {
    if (scope === B.scopeOf(B.NOG)) return true;
    if (scope.startsWith('g:')) return groups.some(g => g.name === scope.slice(2));
    if (scope.startsWith('r:')) return groups.some(g => (g.projects || []).some((/** @type {any} */ p) => p.name === scope.slice(2)));
    return true;
  }

  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(() => B.refresh(), pollMs || RETRY_MS);
  }
  B.reload = () => { rev = ''; return B.refresh(true); };
  B.loaded = () => loaded;
  B.getState = () => ({
    scope: S.r,
    parent: S.pa,
    q: S.q,
    rail: { ...B.rail },
    shut: [...B.shut],
    kidOpen: [...B.kidOpen],
    pinned: B.pickerPinned(),
    ticket: S.t ? { project: S.t.project, id: S.t.id } : null,
    log: S.f && S.f.kind === 'log' ? { project: S.f.project, name: S.f.name } : null,
    full: !!S.full,
    scroll: readScrolls(),
  });

  let typing = 0;
  document.addEventListener('input', (/** @type {any} */ e) => {
    if (e.target.id === 'pkq') { B.pickerFilter(e.target.value); return; }
    if (e.target.id === 'q') {
      S.q = e.target.value;
      S.doneMore = 0;
      persist(true);
      clearTimeout(typing);
      typing = window.setTimeout(() => B.reload(), 150);
    }
  });

  document.addEventListener('pointerdown', (/** @type {any} */ e) => {
    if (B.pickerShown() && !e.target.closest('#pk,#pick')) B.showPicker(false);
  });

  document.addEventListener('scroll', (/** @type {any} */ e) => {
    const t = e.target;
    if (t && t.matches && (t.matches('.cols') || t.matches('.col .in'))) persist(true);
  }, true);

  document.addEventListener('keydown', (/** @type {any} */ e) => {
    if (e.key === 'Escape' && B.pickerShown()) { B.showPicker(false); $('#pick').focus(); return; }
    if (B.pickerShown() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const l = /** @type {any[]} */ ([...document.querySelectorAll('#pkl .pi')]), i = l.indexOf(document.activeElement);
      e.preventDefault();
      l[Math.max(0, Math.min(l.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
      return;
    }
    if (e.key === 'Enter' && e.target.id === 'pkq') { B.pickerFirstMatch()?.click(); return; }
    if (e.key === 'Escape' && (S.t || S.f)) { B.closePanel(); persist(); B.render(); return; }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.card')) { e.preventDefault(); e.target.click(); }
  });

  /** @param {string} scope */
  function pick(scope) {
    S.r = scope;
    S.pa = '';
    S.doneMore = 0;
    persist();
    B.pickerClear();
    if (B.pickerShown()) { B.showPicker(false); $('#pick').focus(); }
    return B.reload();
  }

  const flip = (/** @type {Set<string>} */ set, /** @type {string} */ k) => (set.has(k) ? set.delete(k) : set.add(k));

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('button,a[href],[data-t],.col.rail');
    if (!b) return;
    const d = b.dataset;
    if ('f' in d) { B.request('openFile', { path: d.f }).catch(B.fail); }
    else if ('kid' in d) { flip(B.kidOpen, d.kid); persist(); B.render(); }
    else if ('more' in d) { S.doneMore += 20; B.reload(); }
    else if ('rail' in d || b.matches('.col.rail')) { const st = d.rail || d.st; B.rail[st] = !B.isRail(st); persist(); B.render(); }
    else if ('shut' in d) { flip(B.shut, d.shut); persist(); B.render(); }
    else if ('tk' in d) { B.openTicket(d.tk).then(() => { persist(); B.render(); }).catch(B.fail); }
    else if ('t' in d && !b.matches('button')) {
      const same = S.t && B.ref(S.t.project, S.t.id) === d.t && !b.closest('#panel');
      if (same) { B.closePanel(); persist(); B.render(); }
      else B.openTicket(d.t).then(() => { persist(); B.render(); }).catch(B.fail);
    }
    else if ('log' in d) B.openLog(d.log).then(() => persist()).catch(B.fail);
    else if ('backt' in d) B.backToTicket().then(() => persist()).catch(B.fail);
    else if (b.id === 'pick') { if (!B.pickerPinned() || !$('#pk').offsetWidth) B.showPicker(!B.pickerShown()); }
    else if (b.id === 'pin') { B.togglePin(); persist(); B.render(); }
    else if ('pkg' in d) B.togglePickerGroup(d.pkg);
    else if ('r' in d) pick(d.r);
    else if ('pa' in d) { S.pa = d.pa; if (d.pa) S.r = ''; S.doneMore = 0; persist(); B.reload(); }
    else if ('full' in d) { S.full = !S.full; persist(); B.renderPanel(); }
    else if (b.matches('a[href^="http"]')) { if (B.bridge.shell) { e.preventDefault(); B.bridge.shell.openExternal(b.href).catch(() => {}); } }
    else if ('close' in d) { B.closePanel(); persist(); B.render(); }
    else if ('copyCode' in d) B.copyCode(b);
    else if ('undo' in d) { if (B.undo) B.undo(); B.hideToast(); }
    else if (b.id === 'fold') { B.collapseAll(); persist(); B.render(); }
  });

  B.bindThemeMenu(() => B.render());

  B.ready = Promise.all([B.initTheme(() => B.render()), store.load()]).then(([, saved]) => {
    S.r = typeof saved.scope === 'string' ? saved.scope : '';
    S.pa = typeof saved.parent === 'string' ? saved.parent : '';
    S.q = typeof saved.q === 'string' ? saved.q : '';
    S.full = !!saved.full;
    if (saved.rail && typeof saved.rail === 'object') {
      for (const k of Object.keys(B.rail)) delete B.rail[k];
      for (const [k, v] of Object.entries(saved.rail)) if (typeof v === 'boolean') B.rail[k] = v;
    }
    B.shut.clear();
    if (Array.isArray(saved.shut)) for (const k of saved.shut) if (typeof k === 'string') B.shut.add(k);
    B.kidOpen.clear();
    if (Array.isArray(saved.kidOpen)) for (const k of saved.kidOpen) if (typeof k === 'string') B.kidOpen.add(k);
    B.setPinned(!!saved.pinned);
    if (saved.ticket && typeof saved.ticket.project === 'string' && typeof saved.ticket.id === 'string') {
      S.t = { project: saved.ticket.project, id: saved.ticket.id };
    }
    if (saved.log && typeof saved.log.project === 'string' && typeof saved.log.name === 'string') {
      S.f = { kind: 'log', project: saved.log.project, name: saved.log.name };
    }
    if (B.bridge && B.bridge.document) B.bridge.document.get().catch(() => {});
    B.render();
    return B.refresh(true);
  });
})();
