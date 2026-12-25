(() => {
  const B = /** @type {any} */ (window).Bank;
  const { esc, S } = B;
  const TYPE = { guide: 'g', howto: 'h', gfile: 'x', knowledge: 'k' };
  const TYPE_NAME = { g: 'Hướng dẫn', h: 'Howto', x: 'File khác', k: 'Knowledge' };
  const GLOBAL = 'global';
  const MAX_SHOWN = 60;
  const open = new Set();
  let bankRev = '', bankQ = '';

  B.bank = { files: /** @type {any[]} */ ([]), results: /** @type {any} */ (null) };

  /** @param {string} n */
  const pretty = n => n.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
  /** @param {any} f */
  const fname = f => (f.kind === 'guide' ? 'Hướng dẫn chung' : f.kind === 'gfile' ? ({ inbox: 'Inbox', group: 'Repo và bot' }[/** @type {'inbox' | 'group'} */ (f.name)] || f.name) : f.name === 'overview' ? 'Tổng quan' : pretty(f.name));
  /** @param {any} f */
  const summ = f => (f.kind === 'guide' ? 'Agent đọc file này khi bắt đầu' : f.kind === 'gfile' ? ({ inbox: 'Lời bạn dặn, chờ lượt học tới', group: 'Nhóm này gồm những gì' }[/** @type {'inbox' | 'group'} */ (f.name)] || 'File đi kèm') : f.summary);
  /** @param {any} f */
  const curF = f => (S.f && S.f.kind === 'file' && S.f.path === f.path ? ' aria-current="true"' : '');
  /** @param {any} f */
  const typeOf = f => /** @type {'g' | 'h' | 'x' | 'k'} */ (TYPE[/** @type {'guide'} */ (f.kind)]);

  /** @param {string} g */
  const gFiles = g => B.bank.files.filter((/** @type {any} */ f) => f.kind !== 'knowledge' && f.group === g)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => ['guide', 'howto', 'gfile'].indexOf(a.kind) - ['guide', 'howto', 'gfile'].indexOf(b.kind) || fname(a).localeCompare(fname(b)));
  /** @param {string} r */
  const kFiles = r => B.bank.files.filter((/** @type {any} */ f) => f.kind === 'knowledge' && f.repo === r)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => Number(b.name === 'overview') - Number(a.name === 'overview') || fname(a).localeCompare(fname(b)));

  /** Shared notes gather by the first word of the file name once there are many. */
  /** @param {any[]} list @returns {[string, any[]][]} */
  function clusters(list) {
    if (list.length < 25) return [['', list]];
    /** @type {Record<string, any[]>} */
    const m = {};
    list.forEach(f => (m[f.name.split('-')[0]] ??= []).push(f));
    const big = Object.entries(m).filter(x => x[1].length >= 3).sort((x, y) => x[0].localeCompare(y[0]));
    const rest = Object.values(m).filter(x => x.length < 3).flat();
    return [...big, ...(rest.length ? /** @type {[string, any[]][]} */ ([['Khác', rest]]) : [])];
  }

  /** The group the picker's scope belongs to, or null for "no group". */
  function scopeGroup() {
    if (S.r === '' || S.r === B.scopeOf(B.NOG)) return null;
    if (S.r.startsWith('g:')) return S.r.slice(2);
    const g = B.data.groups.find((/** @type {any} */ x) => x.projects.some((/** @type {any} */ p) => p.name === S.r.slice(2)));
    return g && g.name !== '' ? g.name : null;
  }

  /** @returns {[string, string, any[]][]} knowledge sections: key, label, files */
  function knowledgeSections() {
    if (S.r === '') return clusters(kFiles(GLOBAL)).map(([c, l]) => [`c:${c}`, c || 'knowledge', l]);
    const g = scopeGroup();
    if (g === null) return [];
    const repos = S.r.startsWith('r:') ? [S.r.slice(2)] : [...new Set(B.bank.files.filter((/** @type {any} */ f) => f.kind === 'knowledge' && f.group === g).map((/** @type {any} */ f) => f.repo))].sort();
    return repos.filter(r => kFiles(r).length).map(r => [`c:${r}`, r, kFiles(r)]);
  }

  /** @param {any} f */
  const row = f => `<button class="r1" data-f="${esc(f.path)}"${curF(f)}><b class="${f.dead ? 'old' : ''}">${esc(fname(f))}</b><span>${esc(summ(f))}</span><time class="num">${esc(B.dm(f.date))}</time></button>`;

  function missing() {
    const g = scopeGroup();
    if (S.r === '' || g === null) return '';
    if (S.r.startsWith('r:')) return kFiles(S.r.slice(2)).length ? '' : `<p class="none">${esc(S.r.slice(2))} chưa có knowledge.</p>`;
    const have = new Set(B.bank.files.filter((/** @type {any} */ f) => f.kind === 'knowledge').map((/** @type {any} */ f) => f.repo));
    const gone = (B.data.groups.find((/** @type {any} */ x) => x.name === g) || { projects: [] }).projects.map((/** @type {any} */ p) => p.name).filter((/** @type {string} */ n) => !have.has(n));
    return gone.length ? `<p class="none">Chưa có knowledge: ${gone.map(esc).join(', ')}</p>` : '';
  }

  /** @param {any[]} list @param {number} total */
  function results(list, total) {
    const head = list.length ? `${total} file khớp${total > MAX_SHOWN ? `, hiện ${list.length} file đầu` : ''}` : `Không có file nào khớp “${esc(S.q)}”.`;
    return `<p class="none num">${head}</p>${list.map(f => `<button class="fi2" data-f="${esc(f.path)}"${curF(f)}><b>${esc(fname(f))}</b><span>${esc(f.kind === 'knowledge' ? (f.repo === GLOBAL ? 'Dùng chung' : f.repo) : f.group || 'mọi nhóm')}</span><span>${esc(f.before)}${f.hit ? `<mark>${esc(f.hit)}</mark>` : ''}${esc(f.after)}</span></button>`).join('')}`;
  }

  /** The Bank view: guides and howtos of the group on the left, knowledge by repo on the right. */
  B.bankHtml = () => {
    if (S.q.trim() && B.bank.results) return `<div class="grp"><div class="one res">${results(B.bank.results.results, B.bank.results.total)}</div></div>`;
    const g = scopeGroup(), how = g === null ? [] : gFiles(g), kn = knowledgeSections();
    const by = (/** @type {string} */ t) => how.filter((/** @type {any} */ f) => typeOf(f) === t);
    const left = how.length ? `<section class="gl">${['g', 'h', 'x'].filter(t => by(t).length).map(t => `<div class="blk ty-${t}"><div class="bt"><span class="ty">${TYPE_NAME[/** @type {'g'} */ (t)]}</span><span class="pill num">${by(t).length}</span></div>${by(t).map(row).join('')}</div>`).join('')}</section>` : '';
    const right = kn.map(([k, label, l], i) => {
      const on = open.has(k) !== (i === 0);
      return `<div class="blk ty-k"><button class="bt" data-tw="${esc(k)}" aria-expanded="${on}">${B.car(on)}<span class="ty">Knowledge</span><span class="chip">${esc(label === GLOBAL ? 'Dùng chung' : label)}</span><span class="pill num">${l.length}</span></button>${on ? l.map(row).join('') : ''}</div>`;
    }).join('');
    const empty = !how.length && !kn.length ? `<p class="none">${B.bank.files.length ? 'Chưa có file nào ở đây. Chọn nhóm khác.' : 'Bank chưa có file nào.'}</p>` : '';
    return `<div class="grp"><div class="gcols${how.length ? '' : ' solo'}">${left}<section class="gr">${right}${missing()}${empty}</section></div></div>`;
  };

  B.bankView = { name: 'Bank', placeholder: 'Tìm file trong Bank', html: () => B.bankHtml(), scrollers: () => ['.grp'] };

  /** Asks for the file list and, in the Bank view with a search, for its results; true when something to draw changed. */
  B.refreshBank = async (/** @type {boolean} */ force) => {
    const list = await B.request('files', { rev: bankRev });
    let changed = false;
    if (!list.unchanged) { bankRev = list.rev; B.bank.files = list.files; changed = true; }
    const q = S.v === 'bank' ? S.q.trim() : '';
    if (!q) {
      if (B.bank.results) { B.bank.results = null; changed = true; }
      bankQ = '';
    } else if (force || changed || q !== bankQ) {
      B.bank.results = await B.request('bankSearch', { q });
      bankQ = q;
      changed = true;
    }
    return changed;
  };

  /** Finds a file a text mentions by name, or by path from the bank root; a bare howto name means the howto of the same group. */
  B.refs.file = (/** @type {string} */ name, /** @type {string} */ ctx) => {
    const n = name.replace(/^~\/bank\//, '');
    const hit = B.bank.files.find((/** @type {any} */ f) => f.path === n || f.path.endsWith(`/${n}`));
    if (hit) return hit.path;
    const g = ctx && ctx.startsWith('groups/') ? ctx.split('/')[1] : '';
    const base = n.split('/').pop();
    const how = B.bank.files.find((/** @type {any} */ f) => f.kind === 'howto' && f.group === g && f.path.endsWith(`/${base}`));
    return how ? how.path : null;
  };

  /** @param {string} path */
  B.openFile = async path => {
    if (S.v !== 'bank') { S.v = 'bank'; S.q = ''; }
    S.t = null;
    S.f = { kind: 'file', path };
    await B.loadPanel();
    B.render();
  };

  /** @param {string} text @param {string} format */
  function dataBody(text, format) {
    try {
      if (format === 'jsonl') {
        const rows = text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
        return rows.map(o => `<p><span class="soft num">${esc(B.dm(String(o.at || '')))}</span><br>${esc(o.text ?? '')}</p>`).join('') || '<p>Trống.</p>';
      }
      const j = JSON.parse(text);
      const list = (/** @type {unknown} */ x) => `<ul>${[...new Set(Array.isArray(x) ? x : [])].map(r => `<li>${esc(r)}</li>`).join('')}</ul>`;
      return `<h2>Repo</h2>${list(j.repos)}<h2>Bot</h2>${list(j.bots)}`;
    } catch { return `<pre tabindex="0"><code>${esc(text)}</code></pre>`; }
  }

  /** The file pane beside the list. @param {any} f */
  B.fileHtml = f => {
    const body = f.format === 'md' ? B.md(f.body, f.path) : dataBody(f.body, f.format);
    const title = f.kind === 'knowledge' && f.title ? B.inline(f.title, f.path) : esc(f.kind === 'guide' ? `Hướng dẫn chung của ${f.group}` : fname(f));
    return `<div class="pbar"><b class="key">${esc(TYPE_NAME[typeOf(f)])}</b><span class="sp"></span><button class="btn" data-full>${S.full ? 'Thu lại' : 'Mở rộng'}</button><button class="btn" data-close>${S.full ? 'Về danh sách' : 'Đóng'}</button></div>`
      + `<div class="dp ty-${typeOf(f)}"><h1>${title}</h1><p class="path num">${esc(f.path)}, sửa ${esc(B.dm(f.date))}</p>`
      + (f.invalidAt ? `<p class="wait">Không còn đúng từ ${esc(B.dm(f.invalidAt))}</p>` : '')
      + (f.kind === 'knowledge' && f.summary ? `<p class="sum">${B.inline(f.summary, f.path)}</p>` : '')
      + `<div class="md">${body}</div>${f.truncated ? '<p class="none">File dài, đã cắt bớt.</p>' : ''}</div>`;
  };

  document.addEventListener('click', (/** @type {any} */ e) => {
    const b = e.target.closest('[data-f],[data-tw]');
    if (!b) return;
    if (b.dataset.f) B.openFile(b.dataset.f).catch(B.fail);
    else { const k = b.dataset.tw; if (open.has(k)) open.delete(k); else open.add(k); B.render(); }
  });
})();
