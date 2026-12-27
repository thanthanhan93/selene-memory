import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function hexToRgb(hex: string): number[] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseThemes(css: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const re = /html\[data-theme=(\w+)\]\{([^}]+)\}/g;
  for (const m of css.matchAll(re)) {
    const vars: Record<string, string> = {};
    for (const part of m[2].split(';')) {
      const i = part.indexOf(':');
      if (i > 0) vars[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    out[m[1]] = { ...out[m[1]], ...vars };
  }
  return out;
}

function mix(a: string, b: string, p: number): string {
  const A = hexToRgb(a), B = hexToRgb(b);
  return `#${A.map((v, i) => Math.round(v * p + B[i] * (1 - p)).toString(16).padStart(2, '0')).join('')}`;
}

function parseVars(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${escaped}\\{([^}]+)\\}`).exec(css);
  if (!m) return {};
  const vars: Record<string, string> = {};
  for (const part of m[1].split(';')) {
    const i = part.indexOf(':');
    if (i > 0) vars[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return vars;
}

function rulesOf(css: string): Array<{ selector: string; decls: Record<string, string> }> {
  const out: Array<{ selector: string; decls: Record<string, string> }> = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls: Record<string, string> = {};
    for (const part of m[2].split(';')) {
      const i = part.indexOf(':');
      if (i > 0) decls[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    out.push({ selector: m[1].trim(), decls });
  }
  return out;
}

function splitTop(value: string): string[] {
  const out: string[] = [];
  let depth = 0, buf = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  out.push(buf);
  return out.map(x => x.trim());
}

function colorValue(theme: Record<string, string>, value: string, depth = 0): string {
  if (depth > 8) throw new Error(`color loop: ${value}`);
  const v = value.trim();
  const mixMatch = /^color-mix\(in srgb,(.+)\)$/.exec(v);
  if (mixMatch) {
    const [a, b] = splitTop(mixMatch[1]);
    const part = (p: string) => {
      const trimmed = p.trim();
      const pct = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(trimmed);
      return { color: pct ? pct[1].trim() : trimmed, share: pct ? Number(pct[2]) / 100 : null };
    };
    const A = part(a), B = part(b);
    const share = A.share ?? 1 - (B.share ?? 0.5);
    return mix(colorValue(theme, A.color, depth + 1), colorValue(theme, B.color, depth + 1), share);
  }
  const varMatch = /^var\((--[\w-]+)(?:,(.*))?\)$/.exec(v);
  if (varMatch) {
    if (theme[varMatch[1]] !== undefined) return colorValue(theme, theme[varMatch[1]], depth + 1);
    if (varMatch[2] !== undefined) return colorValue(theme, varMatch[2], depth + 1);
    throw new Error(`unresolved ${varMatch[1]}`);
  }
  return v;
}

function allThemes(css: string): Record<string, Record<string, string>> {
  const root = parseVars(css, ':root');
  const dark = parseVars(css, 'html.dark');
  const generic = parseVars(css, 'html:not([data-theme=orca])');
  const orca = parseVars(css, 'html[data-theme=orca]');
  const orcaDark = parseVars(css, 'html.dark[data-theme=orca]');
  const themes: Record<string, Record<string, string>> = {};
  for (const name of ['indigo', 'light', 'dark', 'terminal', 'forest', 'ember', 'rose', 'paper', 'sea']) {
    const own = parseVars(css, `html[data-theme=${name}]`);
    themes[name] = { ...root, ...own, '--sel': name === 'light' ? own['--sel'] : generic['--sel'] };
  }
  themes['orca-light'] = { ...root, ...orca, '--sel': root['--sel'] };
  themes['orca-dark'] = { ...root, ...dark, ...orca, ...orcaDark, '--sel': dark['--sel'] };
  return themes;
}

test('sidebar default rows keep no fill and the open row keeps --sel with a --pri bar', () => {
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const rules = rulesOf(sidebarCss);
  const fills = rules.filter(r => r.selector === '.nv.fr' || r.selector === '.nv.fr:hover' || r.selector === '.nv.fr[aria-current=true]');
  for (const { selector, decls } of fills) {
    const bg = decls.background ?? decls['background-color'];
    if (!bg) continue;
    if (selector.includes(':hover')) assert.equal(bg, 'var(--hov)', selector);
    else if (selector.includes('[aria-current=true]')) assert.equal(bg, 'var(--sel)', selector);
    else assert.match(bg, /^(none|transparent)$/, selector);
  }
  assert.ok(rules.some(r => r.selector === '.nv.fr:hover' && r.decls.background === 'var(--hov)'));
  assert.ok(rules.some(r => r.selector === '.nv.fr[aria-current=true]' && r.decls.background === 'var(--sel)'));
  const bar = rules.find(r => r.selector === '.nv.fr[aria-current=true]::before');
  assert.ok(bar, 'open row has a ::before bar');
  assert.equal(bar.decls.width, '3px');
  assert.equal(bar.decls.background, 'var(--pri)');
  assert.equal(rules.find(r => r.selector === '.nv.fr')?.decls.position, 'relative');
  assert.equal(rules.find(r => r.selector === '.nv.fr.sys b')?.decls['font-weight'], '600');
  assert.equal(rules.find(r => r.selector === '.nv.fr[aria-current=true] b')?.decls['font-weight'], '650');
  assert.equal(rules.find(r => r.selector === '.tag')?.decls['font-weight'], '600');
  const icon = rules.find(r => r.selector === '.nv.fr.sys .ic');
  assert.ok(icon, 'default file icons are styled');
  assert.equal(icon.decls.width, '15px');
  assert.equal(icon.decls.height, '15px');
  assert.equal(icon.decls['stroke-width'], '1.95');
  assert.equal(icon.decls.stroke, 'var(--fc)');
  assert.ok(rules.some(r => r.selector === '.nv.lr-file.sys .ic' && r.decls['stroke-width'] === '1.95'));
  assert.equal(sidebarCss.includes('.ic-wrap'), false, 'default icons have no box wrapper');
  const pill = rules.find(r => r.selector === '.nv.fr.sys .tag');
  assert.ok(pill, 'default file tags are pills');
  assert.equal(pill.decls.color, 'var(--fc)');
  assert.match(pill.decls.background, /^color-mix\(in srgb,var\(--fc\) 17%,var\(--bg\)\)$/);
  assert.equal(pill.decls.border, undefined);
  const selectedPill = rules.find(r => r.selector === '.nv.fr.sys[aria-current=true] .tag');
  assert.ok(selectedPill, 'selected default file tags keep their role color');
  assert.equal(selectedPill.decls.color, 'var(--fc)');
  assert.match(selectedPill.decls.background, /^color-mix\(in srgb,var\(--fc\) 28%,var\(--bg\)\)$/);
  assert.equal(rules.find(r => r.selector === '.nv.fr[aria-current=true] .tag'), undefined, 'no --fg tag override on selected rows');
});

test('sidebar default-file colors use 7 distinct tokens with WCAG AA pill labels in every theme', () => {
  const css = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const expected = {
    me: '--m1',
    guide: '--s-review',
    overview: '--m5',
    decisions: '--s-running',
    config: '--s-todo',
    cases: '--s-done',
    inbox: '--s-ready',
  };
  const mapping: Record<string, string> = {};
  const overrides: Record<string, Record<string, string>> = {};
  for (const { selector, decls } of rulesOf(sidebarCss)) {
    const fc = decls['--fc'] || '';
    const direct = /^\.k-(\w+)$/.exec(selector);
    if (direct) {
      const m = /^var\((--[\w-]+)\)$/.exec(fc);
      if (m) mapping[direct[1]] = m[1];
    }
    const themed = /^html(?:\.dark)?\[data-theme=(\w+)\](?::not\(\.dark\))?\s+\.k-(\w+)$/.exec(selector);
    if (themed && fc) {
      const baseTheme = themed[1];
      const themeName = baseTheme === 'orca'
        ? (selector.startsWith('html.dark') ? 'orca-dark' : selector.includes(':not(.dark)') ? 'orca-light' : baseTheme)
        : baseTheme;
      if (!overrides[themeName]) overrides[themeName] = {};
      overrides[themeName][themed[2]] = fc;
    }
  }
  assert.deepEqual(mapping, expected);
  const sidebarRules = rulesOf(sidebarCss);
  const baseTag = sidebarRules.find(r => r.selector === '.tag');
  assert.equal(baseTag?.decls.color, 'var(--soft)');
  const pillBg = sidebarRules.find(r => r.selector === '.nv.fr.sys .tag')?.decls.background;
  assert.ok(pillBg, 'default pill background exists');
  const selectedPillBg = sidebarRules.find(r => r.selector === '.nv.fr.sys[aria-current=true] .tag')?.decls.background;
  assert.ok(selectedPillBg, 'selected pill background exists');
  const themes = allThemes(css);
  assert.deepEqual(Object.keys(themes).sort(), ['dark', 'ember', 'forest', 'indigo', 'light', 'orca-dark', 'orca-light', 'paper', 'rose', 'sea', 'terminal']);
  for (const [name, t] of Object.entries(themes)) {
    const resolved: string[] = [];
    for (const [cls, token] of Object.entries(expected)) {
      const decl = overrides[name]?.[cls] || `var(${token})`;
      const theme = { ...t, '--fc': decl };
      const color = colorValue(theme, 'var(--fc)');
      resolved.push(color);
      const backgrounds: Array<[string, string]> = [
        ['--bg', colorValue(t, t['--bg'])],
        ['--sel', colorValue(t, t['--sel'])],
        ['pill', colorValue(theme, pillBg)],
        ['selected pill', colorValue(theme, selectedPillBg)],
      ];
      for (const [label, bg] of backgrounds) {
        const c = contrast(color, bg);
        assert.ok(c >= 4.5, `${name}: .k-${cls} (${decl}) on ${label} (${bg}) contrast ${c.toFixed(2)} < 4.5`);
      }
    }
    assert.equal(new Set(resolved).size, 7, `${name}: 7 default-file colors must be distinct`);
  }
});

test('learn card 4A text classes resolve to theme vars and keep WCAG AA contrast in every theme', () => {
  const css = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const rules = rulesOf(readerCss);
  const expected: Record<string, string> = {};
  for (const cls of ['ctx-text', 'quote', 'rule-text']) {
    const rule = rules.find(r => r.selector === `.kv .${cls}`);
    assert.ok(rule, `.kv .${cls} rule exists`);
    const m = /^var\((--[\w-]+)\)$/.exec(rule.decls.color || '');
    assert.ok(m, `.kv .${cls} color is a theme var: ${rule.decls.color}`);
    expected[cls] = m[1];
  }
  assert.deepEqual(expected, { 'ctx-text': '--soft', quote: '--soft', 'rule-text': '--fg' });
  const themes = allThemes(css);
  assert.deepEqual(Object.keys(themes).sort(), ['dark', 'ember', 'forest', 'indigo', 'light', 'orca-dark', 'orca-light', 'paper', 'rose', 'sea', 'terminal']);
  for (const [name, t] of Object.entries(themes)) {
    const card = colorValue(t, t['--card']);
    for (const [cls, v] of Object.entries(expected)) {
      const c = contrast(colorValue(t, t[v]), card);
      assert.ok(c >= 4.5, `${name}: .kv .${cls} (${v}) on --card contrast ${c.toFixed(2)} < 4.5`);
    }
  }
});

test('all 9 fixed themes meet WCAG AA (>= 4.5) for primary text, soft text, and primary button contrast', () => {
  const css = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const themes = parseThemes(css);
  const expected = ['indigo', 'light', 'dark', 'terminal', 'orca', 'forest', 'ember', 'rose', 'paper', 'sea'];
  assert.deepEqual(Object.keys(themes).sort(), expected.sort());

  const pairs = [
    ['--fg', '--bg'],
    ['--fg', '--card'],
    ['--soft', '--bg'],
    ['--soft', '--card'],
    ['--prit', '--pri'],
  ];

  for (const name of expected) {
    if (name === 'orca') continue;
    const t = themes[name];
    for (const [fg, bg] of pairs) {
      const c = contrast(t[fg], t[bg]);
      assert.ok(c >= 4.5, `${name}: ${fg} (${t[fg]}) on ${bg} (${t[bg]}) contrast ${c.toFixed(2)} < 4.5`);
    }
  }
});
