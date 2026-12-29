(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);
  const esc = B.esc;
  B.refs = { keys: {}, file: () => null, ctx: '' };

  /** @param {string} u */
  const web = u => /^https?:\/\//i.test(u);
  /** @param {string} u @param {string} text */
  const link = (u, text) => `<a href="${u}" target="_blank" rel="noreferrer">${text}</a>`;

  /** @param {string} src @param {string} [ctx] */
  function inline(src, ctx = '') {
    /** @type {string[]} */
    const keep = [];
    /** @param {string} h */
    const hold = h => { keep.push(h); return `\uE000${keep.length - 1}\uE001`; };
    /** @param {string} f */
    const fileRef = f => `<button class="ref" data-f="${esc(f)}">`;
    let s = src.replace(/(`+)(.+?)\1/g, (_, _a, c) => {
      const f = /^[\w./-]+\.md$/.test(c) && B.refs.file(c, ctx);
      const h = `<code>${esc(c.trim())}</code>`;
      return hold(f ? `${fileRef(f)}${h}</button>` : h);
    });
    s = esc(s);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => {
      if (web(u)) return hold(link(u, t));
      const f = B.refs.file(u, ctx);
      return f ? hold(`${fileRef(f)}${t}</button>`) : t;
    });
    s = s.replace(/\bhttps?:\/\/[^\s<)\uE000]+[^\s<).,;:\uE000]/g, u => hold(link(u, u)));
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^\s*][^*]*?)\*(?=[\s).,;:]|$)/g, '$1<em>$2</em>');
    s = s.replace(/\b[A-Z]{2,6}-\d+\b/g, k => {
      const t = B.refs.keys[k];
      return t ? `<button class="ref" data-tk="${esc(B.ref(t.project, t.id))}">${k}</button>` : k;
    });
    for (let i = 0; i < 3; i++) s = s.replace(/\uE000(\d+)\uE001/g, (_, n) => keep[n]);
    return s;
  }

  /** @param {string} text @param {Map<string, number>} seen */
  function slug(text, seen) {
    const base = String(text || '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_~<>]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'sec';
    let n = (seen.get(base) || 0) + 1;
    let id = n === 1 ? base : `${base}-${n}`;
    while (seen.has(id)) {
      n += 1;
      id = `${base}-${n}`;
    }
    seen.set(base, n);
    seen.set(id, 1);
    return id;
  }

  /** @param {string} src */
  function mdToc(src) {
    const L = String(src || '').replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, '').split('\n');
    /** @type {Array<{ level: number, text: string, id: string }>} */
    const out = [];
    const seen = new Map();
    let inFence = false;
    for (const l of L) {
      if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
      if (inFence) continue;
      const m = /^(#{2,3})\s+(.*)$/.exec(l);
      if (!m) continue;
      const raw = m[2].trim();
      const text = raw.replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1').trim();
      out.push({ level: m[1].length, text, id: slug(raw, seen) });
    }
    return out;
  }

  /** @param {string} src @param {string} [ctx] @param {Map<string, number>} [seenIds] */
  function md(src, ctx = '', seenIds = new Map()) {
    const L = src.replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, '').split('\n');
    let i = 0, out = '';
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    const I = (/** @type {string} */ t) => inline(t, ctx);
    function fence() {
      const pad = (/^\s*/.exec(L[i])?.[0] || '').length;
      i++;
      const c = [];
      while (i < L.length && !/^\s*```/.test(L[i])) { c.push(L[i].slice(Math.min(pad, (/^\s*/.exec(L[i])?.[0] || '').length))); i++; }
      i++;
      return `<div class="code-wrap"><button class="code-copy" type="button" data-copy-code="1" aria-label="Chép đoạn mã">Chép</button><pre tabindex="0"><code>${esc(c.join('\n'))}</code></pre></div>`;
    }
    /** @param {number} ind */
    function list(ind) {
      const first = li.exec(L[i]);
      const ol = /\d/.test(first?.[2] || '');
      let h = '';
      while (i < L.length) {
        const m = li.exec(L[i]);
        if (!m || m[1].length < ind) break;
        if (m[1].length > ind) { h = h.replace(/<\/li>$/, '') + list(m[1].length) + '</li>'; continue; }
        if (/\d/.test(m[2]) !== ol) break;
        i++;
        let t = m[3], code = '';
        while (i < L.length && L[i].trim() && !li.test(L[i]) && /^\s/.test(L[i])) {
          if (/^\s*```/.test(L[i])) { code += fence(); continue; }
          t += ` ${L[i].trim()}`;
          i++;
        }
        const c = /^\[( |x|X)\]\s+(.*)$/.exec(t);
        h += c ? `<li class="ck">${B.box(c[1] !== ' ')}${I(c[2])}${code}</li>` : `<li>${I(t)}${code}</li>`;
        const next = i < L.length && !L[i].trim() ? li.exec(L[i + 1] ?? '') : null;
        if (next && next[1].length >= ind) i++;
      }
      return ol ? `<ol>${h}</ol>` : `<ul>${h}</ul>`;
    }
    const cells = (/** @type {string} */ l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(x => x.trim().replace(/\\\|/g, '|'));
    while (i < L.length) {
      const l = L[i];
      let m;
      if (!l.trim()) { i++; continue; }
      if (/^\s*```/.test(l)) { out += fence(); continue; }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) {
        const n = Math.min(4, m[1].length);
        const idAttr = m[1].length === 2 || m[1].length === 3 ? ` id="${esc(slug(m[2].trim(), seenIds))}"` : '';
        out += `<h${n}${idAttr}>${I(m[2])}</h${n}>`;
        i++;
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out += '<hr>'; i++; continue; }
      if (/^\s*\|/.test(l) && /^\s*\|?[\s:|-]+$/.test(L[i + 1] || '')) {
        const h = cells(l);
        i += 2;
        let b = '';
        while (i < L.length && /^\s*\|/.test(L[i])) b += `<tr>${cells(L[i++]).map(c => `<td>${I(c)}</td>`).join('')}</tr>`;
        out += `<div class="tb"><table><thead><tr>${h.map(c => `<th>${I(c)}</th>`).join('')}</tr></thead><tbody>${b}</tbody></table></div>`;
        continue;
      }
      if (/^\s*>/.test(l)) {
        const q = [];
        while (i < L.length && /^\s*>/.test(L[i])) q.push(L[i++].replace(/^\s*>\s?/, ''));
        out += `<blockquote>${md(q.join('\n'), ctx, seenIds)}</blockquote>`;
        continue;
      }
      const lm = li.exec(l);
      if (lm) { out += list(lm[1].length); continue; }
      const p = [l.trim()];
      i++;
      while (i < L.length && L[i].trim() && !/^(#{1,6}\s|\s*```|\s*>|\s*\|)/.test(L[i]) && !li.test(L[i]) && !/^(Intent|Todo|Cause|catchable|Parent|Goal|Status|Source|Scope):/.test(L[i])) p.push(L[i++].trim());
      out += `<p>${I(p.join(' '))}</p>`;
    }
    return out;
  }

  B.inline = inline;
  B.md = md;
  B.mdToc = mdToc;
})();
