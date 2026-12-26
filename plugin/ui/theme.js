(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const THEMES = [
    ['indigo', 'Indigo'],
    ['light', 'Sáng'],
    ['dark', 'Tối'],
    ['terminal', 'Terminal'],
    ['orca', 'Theo Orca'],
    ['forest', 'Rừng đêm'],
    ['ember', 'Than hồng'],
    ['rose', 'Mận chín'],
    ['paper', 'Giấy ấm'],
    ['sea', 'Biển sáng'],
  ];
  let theme = 'indigo';

  B.THEMES = THEMES;
  B.getTheme = () => theme;

  /** @param {string} t @param {boolean} [quiet] */
  B.setTheme = (t, quiet = false) => {
    theme = THEMES.some(x => x[0] === t) ? t : 'indigo';
    document.documentElement.dataset.theme = theme;
    if (!quiet && B.bridge && B.bridge.storage) B.bridge.storage.set('theme', theme).catch(() => {});
    B.renderThemeMenu();
  };

  B.renderThemeMenu = () => {
    const el = B.$('#thmm');
    if (!el) return;
    el.innerHTML = THEMES.map(([k, n]) => `<button role="menuitemradio" aria-checked="${k === theme}" data-th="${k}"><i class="sw-${k}"></i>${n}</button>`).join('');
  };

  /** @param {boolean} open */
  B.themeMenu = open => {
    const menu = B.$('#thmm'), btn = B.$('#thm');
    if (!menu || !btn) return;
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) { const cur = menu.querySelector('[aria-checked=true]'); if (cur) cur.focus(); }
  };

  /** @param {() => void} [onChange] */
  B.bindThemeMenu = onChange => {
    document.addEventListener('pointerdown', (/** @type {any} */ e) => {
      const menu = B.$('#thmm');
      if (menu && !menu.hidden && !e.target.closest('#thmm,#thm')) B.themeMenu(false);
    });
    document.addEventListener('keydown', (/** @type {any} */ e) => {
      const menu = B.$('#thmm');
      if (!menu || menu.hidden) return;
      if (e.key === 'Escape') { B.themeMenu(false); const btn = B.$('#thm'); if (btn) btn.focus(); return; }
      if (/^Arrow(Up|Down)$/.test(e.key)) {
        e.preventDefault();
        const l = /** @type {any[]} */ ([...menu.querySelectorAll('button')]);
        l[(l.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : l.length - 1)) % l.length].focus();
      }
    });
    document.addEventListener('click', (/** @type {any} */ e) => {
      const b = e.target.closest('#thm,[data-th]');
      if (!b) return;
      if (b.id === 'thm') { const menu = B.$('#thmm'); if (menu) B.themeMenu(menu.hidden); }
      else if ('th' in b.dataset) {
        B.setTheme(b.dataset.th);
        B.themeMenu(false);
        if (onChange) onChange();
        const btn = B.$('#thm');
        if (btn) btn.focus();
      }
    });
  };

  /** @param {() => void} [onSync] */
  B.initTheme = async onSync => {
    B.setTheme('indigo', true);
    const st = B.bridge && B.bridge.storage;
    if (!st) return theme;
    if (typeof st.onDidChange === 'function') {
      st.onDidChange((/** @type {any} */ ev) => {
        if (ev && ev.key && ev.key !== 'theme') return;
        st.get('theme').then((/** @type {string | null} */ t) => {
          if (t && t !== theme) { B.setTheme(t, true); if (onSync) onSync(); }
        }).catch(() => {});
      });
    }
    try {
      const t = await st.get('theme');
      if (t) B.setTheme(t, true);
    } catch {}
    return theme;
  };
})();
