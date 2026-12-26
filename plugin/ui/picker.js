(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const { esc, S, lc, gLabel } = B;
  const open = new Set();
  let shown = false, pinned = false, filter = '';

  /** @param {string} r */
  const groupOfScope = r => (!r ? null : r.startsWith('g:') ? r.slice(2) : (B.data.groups.find((/** @type {import('../protocol.ts').BoardPickerGroup} */ g) => g.projects.some((/** @type {import('../protocol.ts').BoardPickerProject} */ p) => p.name === r)) || {}).name ?? null);
  /** @param {string} scopeName */
  const groupKey = scopeName => (scopeName === B.NOG ? '' : scopeName);

  B.pickerShown = () => shown;
  B.pickerPinned = () => pinned;
  B.setPinned = (/** @type {boolean} */ on) => { pinned = !!on; shown = false; };

  /** @param {string} x @param {string} h @param {number} n @param {string} c */
  const item = (x, h, n, c) => `<button class="pi ${c}" data-r="${esc(x)}"${S.r === x ? ' aria-current="true"' : ''}>${h}<span class="num">${n}</span></button>`;

  B.drawPicker = () => {
    const groups = B.data.groups, q = lc(filter.trim());
    const cur = groupOfScope(S.r) === null ? null : groupKey(String(groupOfScope(S.r)).replace(/^-$/, ''));
    const repo = S.r.startsWith('r:') ? S.r.slice(2) : '';
    const label = S.r ? (cur === null ? S.r : gLabel(cur)) : 'Tất cả nhóm';
    B.$('#pick').innerHTML = `<span class="el">${esc(label)}</span>${repo ? `<span class="chip el">${esc(repo)}</span>` : ''}<span class="dn" aria-hidden="true">▾</span>`;
    B.$('#pick').setAttribute('aria-expanded', String(shown || pinned));
    const rows = groups.map((/** @type {import('../protocol.ts').BoardPickerGroup} */ g) => {
      const gm = lc(gLabel(g.name)).includes(q);
      const repos = q && !gm ? g.projects.filter((/** @type {import('../protocol.ts').BoardPickerProject} */ p) => lc(p.name).includes(q)) : g.projects;
      if (q && !gm && !repos.length) return '';
      const isOpen = q ? !gm || repos.length < 9 : open.has(g.name) !== (g.name === cur);
      return `<div class="pg"><button class="pt" data-pkg="${esc(g.name)}" aria-expanded="${isOpen}" aria-label="${isOpen ? 'Thu' : 'Mở'} repo của ${esc(gLabel(g.name))}">${repos.length ? B.car(isOpen) : ''}</button>${item(B.scopeOf(g.name), `<span class="el">${esc(gLabel(g.name))}</span>`, g.count, 'g')}</div>`
        + (isOpen ? repos.map((/** @type {import('../protocol.ts').BoardPickerProject} */ p) => item(`r:${p.name}`, `<span class="el">${esc(p.name)}</span>`, p.count, 'r')).join('') : '');
    }).join('');
    B.$('#pkl').innerHTML = (q ? '' : item('', '<span class="el">Tất cả nhóm</span>', B.data.total, 'g top')) + (rows || '<p class="none">Không có nhóm hay repo nào khớp.</p>');
    B.$('#pin').textContent = pinned ? 'Bỏ ghim' : 'Ghim bên trái';
    B.$('#pin').setAttribute('aria-pressed', String(pinned));
    B.$('#pk').classList.toggle('on', shown);
    document.documentElement.toggleAttribute('data-pin', pinned);
    const top = B.$('#top').offsetHeight;
    B.$('#pk').style.cssText = pinned ? `top:${top}px` : `top:${top - 3}px;left:${B.$('#pick').offsetLeft}px`;
  };

  /** @param {boolean} on */
  B.showPicker = on => {
    shown = on;
    filter = '';
    B.$('#pkq').value = '';
    B.drawPicker();
    if (on) B.$('#pkq').focus();
  };
  B.togglePin = () => { pinned = !pinned; shown = false; };
  B.togglePickerGroup = (/** @type {string} */ name) => { if (open.has(name)) open.delete(name); else open.add(name); B.drawPicker(); };
  B.pickerFilter = (/** @type {string} */ v) => { filter = v; B.drawPicker(); };
  B.pickerClear = () => open.clear();
  B.pickerFirstMatch = () => {
    const rows = [...document.querySelectorAll('#pkl .pi')];
    const hit = rows.find(x => lc(x.querySelector('.el')?.textContent || '').includes(lc(filter.trim()))) || rows[0];
    return hit;
  };
})();
