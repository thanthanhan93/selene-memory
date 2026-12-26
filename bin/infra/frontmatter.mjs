// Frontmatter infra: parses frontmatter blocks, returns bodies and sets fields.
export const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
/** @param {string} t */
export const bodyOf = t => t.replace(FM_RE, '');
/** @param {string} t */
export function parse(t) {
  /** @type {Record<string, any>} */
  const fm = {};
  const m = t.match(FM_RE);
  if (!m) return { fm: null, body: t, raw: t };
  /** @param {string} x */
  const unq = x => x.trim().replace(/^(["'])(.*)\1$/, '$2');
  const ls = m[1].split(/\r?\n/);
  for (let i = 0; i < ls.length; i++) {
    const k = ls[i].match(/^([\w-]+):\s*(.*)$/); if (!k) continue;
    /** @type {string | string[]} */
    let v = k[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map(unq).filter(Boolean);
    else if (v === '') {
      const items = [];
      while (i + 1 < ls.length && /^\s*-\s+/.test(ls[i + 1])) items.push(unq(ls[++i].replace(/^\s*-\s+/, '')));
      if (items.length) v = items;
    } else v = unq(v);
    fm[k[1]] = v;
  }
  return { fm, body: t.slice(m[0].length), raw: t };
}

/** @param {string} content @param {Record<string, any>} kv */
export function setFm(content, kv) {
  const m = content.match(FM_RE);
  const lines = m ? m[1].split(/\r?\n/) : [];
  for (const [k, v] of Object.entries(kv)) {
    const idx = lines.findIndex(l => l.startsWith(`${k}:`));
    if (idx >= 0) {
      let end = idx + 1;
      if (/^[\w-]+:\s*$/.test(lines[idx])) while (end < lines.length && /^\s*-\s+/.test(lines[end])) end++;
      if (v === null) lines.splice(idx, end - idx);
      else lines.splice(idx, end - idx, `${k}: ${v}`);
    } else if (v !== null) {
      lines.push(`${k}: ${v}`);
    }
  }
  const body = m ? content.slice(m[0].length) : content;
  const fmText = lines.filter((l, i) => l !== '' || i < lines.length - 1).join('\n').trimEnd();
  return fmText ? `---\n${fmText}\n---\n${body}` : body;
}
