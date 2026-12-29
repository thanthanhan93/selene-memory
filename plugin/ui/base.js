(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ ({});
  /** @type {any} */ (window).Bank = B;

  B.SCHEMA = 2;
  B.NOG = '-';
  B.STATE = { triage: 'Triage', todo: 'Todo', ready: 'Ready', running: 'Running', review: 'Review', blocked: 'Blocked', done: 'Done' };
  B.COLS = Object.keys(B.STATE);
  B.S = { v: 'kanban', t: null, f: null, q: '', r: '', pa: '', full: false, doneMore: 0 };
  B.bridge = /** @type {any} */ (window).orca;

  /** @param {string} s */
  B.$ = s => /** @type {any} */ (document.querySelector(s));
  /** @param {unknown} s */
  B.esc = s => String(s).replace(/[&<>"]/g, c => (/** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }))[c]);
  /** @param {unknown} s */
  B.plain = s => B.esc(String(s).replace(/[`*]/g, ''));
  /** @param {string} s */
  B.lc = s => s.toLowerCase();
  /** @param {string} g */
  B.gLabel = g => (g === '' ? 'Ngoài nhóm' : g);
  /** @param {string} g */
  B.scopeOf = g => `g:${g === '' ? B.NOG : g}`;
  /** @param {string} s */
  B.dm = s => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : '');
  /** @param {string} project @param {string} id */
  B.ref = (project, id) => `${project}/${id}`;
  /** @param {string} ref */
  B.unref = ref => { const i = ref.indexOf('/'); return { project: ref.slice(0, i), id: ref.slice(i + 1) }; };

  /** @param {number | null | undefined} ms */
  B.age = ms => {
    if (ms == null) return '';
    const d = new Date(ms), now = Date.now();
    const days = Math.floor((now - ms) / 864e5);
    const exact = d.getHours() + d.getMinutes() + d.getSeconds() > 0;
    if (days < 1 && exact) {
      const h = Math.floor((now - ms) / 36e5);
      return h < 1 ? `${Math.max(1, Math.floor((now - ms) / 6e4))} phút` : `${h} giờ`;
    }
    return days < 1 ? 'hôm nay' : `${days} ngày`;
  };
  /** @param {string} date */
  B.dateMs = date => new Date(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)).getTime();

  B.HUES = { teal: 173, indigo: 239, amber: 38, rose: 346, sky: 199, lime: 84, violet: 262, orange: 24, cyan: 187, pink: 322, emerald: 152, purple: 292 };
  /** @param {string} x */
  const hash = x => [...x].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
  /** @param {string} family @param {string} color */
  B.hueOf = (family, color) => {
    if (!family) return null;
    const list = Object.values(B.HUES);
    return Object.hasOwn(B.HUES, color) ? B.HUES[color] : list[hash(family) % list.length];
  };
  /** @param {string} family @param {string} color */
  B.hs = (family, color) => { const h = B.hueOf(family, color); return h == null ? '' : ` style="--h:${h}"`; };
  /** @param {string} family */
  B.hc = family => (family ? ' hued' : '');

  B.PRI = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 5.5v5M4 5.5a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Zm0 8.5a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 4 14Zm8 0a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Zm0-3.5V6.2c0-1.2-.8-2-2-2H8m0 0 1.8-1.9M8 4.2l1.8 1.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  B.CHECK = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 6.5 5 9l5-6"/></svg>';
  /** @param {boolean} on */
  B.box = on => `<span class="box ${on ? 'on' : ''}" role="img" aria-label="${on ? 'đã xong' : 'chưa xong'}">${on ? B.CHECK : ''}</span>`;
  /** @param {string} k */
  B.kindTag = k => (k ? `<span class="kd k-${B.esc(k)}">${B.esc(k)}</span>` : '');
  /** @param {boolean} o */
  B.car = o => `<span class="car ${o ? 'o' : ''}" aria-hidden="true">▸</span>`;
  /** @param {string | null | undefined} state */
  B.prState = state => (state ? ` ${B.esc(state.toLowerCase())}` : '');

  /**
   * @template {import('../protocol.ts').RequestName} K
   * @param {K} name
   * @param {import('../protocol.ts').Requests[K]} input
   * @returns {Promise<import('../protocol.ts').Responses[K]>}
   */
  B.request = (name, input) => B.bridge.plugin.request(name, input);

  const banner = () => B.$('#err');
  /** @param {any} e */
  B.fail = e => {
    const code = e && e.code ? `${e.code}: ` : '';
    const text = e && e.code === 'unknown_method' ? `Worker chưa có hàm này (${e.message}). Nạp lại plugin để tab và worker cùng phiên bản.` : `${code}${e && e.message ? e.message : String(e)}`;
    banner().textContent = text;
    banner().classList.add('on');
  };
  B.clearFail = () => { banner().classList.remove('on'); banner().textContent = ''; };

  let toastTimer = 0;
  /** @param {string} text @param {(() => void) | null} [undo] */
  B.toast = (text, undo) => {
    const t = B.$('#toast');
    t.innerHTML = `<span>${B.esc(text)}</span>${undo ? '<button data-undo>Hoàn tác</button>' : ''}`;
    B.undo = undo || null;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => t.classList.remove('on'), 6000);
  };
  B.hideToast = () => B.$('#toast').classList.remove('on');

  /** @param {any} btn */
  B.copyCode = btn => {
    const wrap = btn && typeof btn.closest === 'function' ? btn.closest('.code-wrap') : null;
    const code = wrap && typeof wrap.querySelector === 'function' ? wrap.querySelector('code') : null;
    const text = code ? String(code.textContent || '') : '';
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      nav.clipboard.writeText(text).then(() => {
        btn.textContent = 'Đã chép';
        setTimeout(() => { btn.textContent = 'Chép'; }, 1500);
      }).catch(() => B.toast('Không chép được'));
    } else {
      B.toast('Không chép được');
    }
  };

  /** @param {() => any[]} getFiles */
  B.fileRefResolver = getFiles => (/** @type {string} */ name, /** @type {string} */ ctx) => {
    const files = getFiles();
    const n = name.replace(/^~\/bank\//, '');
    const hit = files.find((/** @type {any} */ f) => f.path === n || f.path.endsWith(`/${n}`));
    if (hit) return hit.path;
    const g = ctx && ctx.startsWith('groups/') ? ctx.split('/')[1] : '';
    const base = n.split('/').pop();
    const how = files.find((/** @type {any} */ f) => f.kind === 'howto' && f.group === g && f.path.endsWith(`/${base}`));
    return how ? how.path : null;
  };
})();
