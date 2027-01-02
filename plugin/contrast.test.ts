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

interface CssRule { selector: string; decls: Record<string, string>; order: number }
interface CascadeEl { tag: string; classes: string[]; attrs?: Record<string, string>; firstChild?: boolean; lastChild?: boolean }

const THEME_NAMES = ['dark', 'ember', 'forest', 'indigo', 'light', 'orca-dark', 'orca-light', 'paper', 'rose', 'sea', 'terminal'];

function cascadeRules(css: string, startOrder: number): CssRule[] {
  const out: CssRule[] = [];
  for (const { selector, decls } of rulesOf(css)) {
    for (const one of splitTop(selector)) out.push({ selector: one, decls, order: startOrder + out.length });
  }
  return out;
}

function specificity(selector: string): [number, number, number] {
  const clean = selector.replace(/::[\w-]+/g, '');
  const a = (clean.match(/#[\w-]+/g) || []).length;
  const b = (clean.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+(?:\([^)]*\))?/g) || []).length;
  const c = (clean.replace(/[.#][\w-]+|\[[^\]]+\]|:[\w-]+(?:\([^)]*\))?|[*>+~]/g, ' ').match(/[a-zA-Z][\w-]*/g) || []).length;
  return [a, b, c];
}

function compareSpec(x: [number, number, number], y: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function compoundMatches(comp: string, el: CascadeEl): boolean {
  if (comp.includes('::')) return false;
  const tokens = comp.match(/\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?|\.[\w-]+|#[\w-]+|[a-zA-Z*][\w-]*/g) || [];
  for (const t of tokens) {
    if (t === '*') continue;
    if (t.startsWith('.')) {
      if (!el.classes.includes(t.slice(1))) return false;
    } else if (t.startsWith('#')) {
      return false;
    } else if (t.startsWith('[')) {
      const m = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/.exec(t);
      if (!m) return false;
      const val = m[2] ?? m[3] ?? m[4];
      const attrs = el.attrs || {};
      if (val === undefined) { if (!(m[1] in attrs)) return false; }
      else if (attrs[m[1]] !== val) return false;
    } else if (t.startsWith(':')) {
      if (t === ':last-child') { if (!el.lastChild) return false; }
      else if (t === ':first-child') { if (!el.firstChild) return false; }
      else return false;
    } else if (el.tag !== t.toLowerCase()) return false;
  }
  return true;
}

function selectorMatches(selector: string, chain: CascadeEl[]): boolean {
  const tokens = selector.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
  const compounds: string[] = [];
  const combinators: string[] = [];
  let pending = ' ';
  for (const tok of tokens) {
    if (tok === '>') { pending = '>'; continue; }
    if (compounds.length) combinators.push(pending);
    compounds.push(tok);
    pending = ' ';
  }
  if (!compounds.length) return false;
  let ci = chain.length - 1;
  if (!compoundMatches(compounds[compounds.length - 1], chain[ci])) return false;
  for (let k = compounds.length - 2; k >= 0; k--) {
    if (combinators[k] === '>') {
      ci -= 1;
      if (ci < 0 || !compoundMatches(compounds[k], chain[ci])) return false;
    } else {
      let found = false;
      for (let j = ci - 1; j >= 0; j--) {
        if (compoundMatches(compounds[k], chain[j])) { ci = j; found = true; break; }
      }
      if (!found) return false;
    }
  }
  return true;
}

function winningDecl(rules: CssRule[], chain: CascadeEl[], prop: string): string | undefined {
  let best: { spec: [number, number, number]; order: number; value: string } | undefined;
  for (const r of rules) {
    if (!selectorMatches(r.selector, chain)) continue;
    let value = r.decls[prop];
    if (value === undefined && prop === 'font-size' && r.decls.font !== undefined) {
      if (r.decls.font === 'inherit') value = 'inherit';
      else {
        const m = /^([\d.]+px)/.exec(r.decls.font);
        if (m) value = m[1];
      }
    }
    if (value === undefined) continue;
    const spec = specificity(r.selector);
    if (!best || compareSpec(spec, best.spec) > 0 || (compareSpec(spec, best.spec) === 0 && r.order > best.order)) {
      best = { spec, order: r.order, value };
    }
  }
  return best?.value;
}

function computedProperty(prop: string, chain: CascadeEl[], rules: CssRule[], theme: Record<string, string>): string {
  for (let i = chain.length - 1; i >= 0; i--) {
    const v = winningDecl(rules, chain.slice(0, i + 1), prop);
    if (v === undefined || v === 'inherit') continue;
    return prop === 'color' ? colorValue(theme, v) : v;
  }
  throw new Error(`no ${prop} for ${chain[chain.length - 1].tag}`);
}

test('day row date and status badges compute to --fg and semantic status colors in every theme', () => {
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const rules = [...cascadeRules(themeCss, 0), ...cascadeRules(sidebarCss, 100000)];
  const body: CascadeEl = { tag: 'body', classes: [] };
  const dayChain = (spanClasses: string[], opts: { hot?: boolean; lastChild?: boolean; firstChild?: boolean }): CascadeEl[] => [
    body,
    { tag: 'button', classes: ['nv', 'lr-day', ...(opts.hot ? ['hot'] : [])] },
    { tag: 'b', classes: [] },
    { tag: 'span', classes: spanClasses, firstChild: opts.firstChild, lastChild: opts.lastChild },
  ];
  const date = dayChain(['el', 'num'], { firstChild: true });
  const ok = dayChain(['rstat', 'ok', 'num'], { lastChild: true });
  const wait = dayChain(['rstat', 'wait', 'num'], { hot: true, lastChild: true });
  const err = dayChain(['rstat', 'err', 'num'], { lastChild: true });
  const file = [
    body,
    { tag: 'button', classes: ['nv', 'lr-file', 'sys', 'k-me'] },
    { tag: 'b', classes: [] },
    { tag: 'span', classes: ['cnt-wrap'] },
    { tag: 'span', classes: ['num'], lastChild: true },
  ];
  const themes = allThemes(themeCss);
  assert.deepEqual(Object.keys(themes).sort(), THEME_NAMES);
  for (const [name, t] of Object.entries(themes)) {
    const colors: Array<[string, CascadeEl[], string]> = [
      ['date', date, '--fg'],
      ['ok badge', ok, '--green'],
      ['wait badge', wait, '--amb'],
      ['err badge', err, '--red'],
      ['file count', file, '--soft'],
    ];
    for (const [label, chain, token] of colors) {
      const got = computedProperty('color', chain, rules, t);
      const want = colorValue(t, `var(${token})`);
      assert.equal(got, want, `${name}: ${label} color ${got} !== ${token} ${want}`);
    }
    assert.equal(computedProperty('font-size', date, rules, t), '13.5px', `${name}: date font-size`);
    assert.equal(computedProperty('font-size', file, rules, t), '12px', `${name}: file count font-size`);
    const soft = colorValue(t, 'var(--soft)');
    assert.notEqual(computedProperty('color', date, rules, t), soft, `${name}: date must not resolve to --soft`);
  }
});

test('day row completed meta D1 counts keep WCAG AA contrast on --bg in every theme', () => {
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const rules = rulesOf(sidebarCss);
  const expected: Record<string, string> = {};
  for (const cls of ['d1-acc', 'd1-rej']) {
    const rule = rules.find(r => r.selector === `.${cls}`);
    assert.ok(rule, `.${cls} rule exists`);
    assert.ok(rule.decls.color, `.${cls} sets color`);
    expected[cls] = rule.decls.color;
  }
  const themes = allThemes(themeCss);
  assert.deepEqual(Object.keys(themes).sort(), THEME_NAMES);
  for (const [name, t] of Object.entries(themes)) {
    const bg = colorValue(t, 'var(--bg)');
    assert.equal(colorValue(t, expected['d1-acc']), colorValue(t, 'var(--green)'), `${name}: .d1-acc color`);
    assert.equal(colorValue(t, expected['d1-rej']), colorValue(t, 'color-mix(in srgb,var(--red) 72%,var(--soft))'), `${name}: .d1-rej color`);
    for (const [cls, decl] of Object.entries(expected)) {
      const c = contrast(colorValue(t, decl), bg);
      assert.ok(c >= 4.5, `${name}: .${cls} (${decl}) on --bg (${bg}) contrast ${c.toFixed(2)} < 4.5`);
    }
  }
});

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

test('learn card text, chip and target classes resolve to theme vars and keep WCAG AA contrast in every theme', () => {
  const css = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const rules = rulesOf(readerCss);
  const wanted: Array<[string, string, string]> = [
    ['ctx', '.ctx', '--soft'],
    ['quote', '.quote', '--soft'],
    ['why', '.why', '--soft'],
    ['rule', '.f .rule', '--fg'],
    ['open', '.open', '--cy'],
    ['warn', '.warn', '--amb'],
    ['old date', '.f .old time', '--red'],
    ['chip yes', '.f .p.yes', '--green'],
    ['chip no', '.f .p.no', '--red'],
    ['chip unk', '.f .p.unk', '--amb'],
  ];
  const expected: Record<string, string> = {};
  for (const [label, selector, token] of wanted) {
    const rule = rules.find(r => r.selector === selector);
    assert.ok(rule, `${selector} rule exists`);
    assert.equal(rule.decls.color, `var(${token})`, `${label} ${selector} color`);
    expected[label] = token;
  }
  const themes = allThemes(css);
  assert.deepEqual(Object.keys(themes).sort(), ['dark', 'ember', 'forest', 'indigo', 'light', 'orca-dark', 'orca-light', 'paper', 'rose', 'sea', 'terminal']);
  for (const [name, t] of Object.entries(themes)) {
    const card = colorValue(t, t['--card']);
    for (const [label, token] of Object.entries(expected)) {
      const c = contrast(colorValue(t, t[token]), card);
      assert.ok(c >= 4.5, `${name}: ${label} (${token}) on --card contrast ${c.toFixed(2)} < 4.5`);
    }
  }
});

test('card chip rules stay scoped so primary action buttons keep their own padding, font and cursor', () => {
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const rules = cascadeRules(readerCss, 0);
  const body: CascadeEl = { tag: 'body', classes: [] };
  const action: CascadeEl[] = [body, { tag: 'button', classes: ['go', 'p'] }];
  assert.equal(winningDecl(rules, action, 'font-size'), '13px');
  assert.equal(winningDecl(rules, action, 'padding'), '6px 14px');
  assert.equal(winningDecl(rules, action, 'cursor'), undefined);
  const chip: CascadeEl[] = [body, { tag: 'dl', classes: ['f'] }, { tag: 'span', classes: ['p', 'unk'] }];
  assert.equal(winningDecl(rules, chip, 'font-size'), '12px');
  assert.equal(winningDecl(rules, chip, 'padding'), '2px 8px');
  assert.equal(winningDecl(rules, chip, 'cursor'), 'help');
});

test('wait margin rule is scoped to the reader warning paragraph and never shifts sidebar badges or dots', () => {
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const readerCss = readFileSync(new URL('./ui/reader.css', import.meta.url), 'utf8');
  const themeRules = cascadeRules(themeCss, 0);
  const sidebarRules = cascadeRules(sidebarCss, 100000);
  const readerRules = [...themeRules, ...cascadeRules(readerCss, 200000)];
  const body: CascadeEl = { tag: 'body', classes: [] };
  const dayButton: CascadeEl = { tag: 'button', classes: ['nv', 'lr-day', 'hot'] };
  const bold: CascadeEl = { tag: 'b', classes: [] };
  const badge: CascadeEl[] = [body, dayButton, bold, { tag: 'span', classes: ['rstat', 'wait', 'num'] }];
  const dot: CascadeEl[] = [...badge, { tag: 'span', classes: ['dot', 'wait'] }];
  const tag: CascadeEl[] = [body, dayButton, bold, { tag: 'span', classes: ['tag', 'wait'] }];
  const sidebarAll = [...themeRules, ...sidebarRules];
  const readerTag: CascadeEl[] = [body, { tag: 'div', classes: ['grp-3b-h'] }, { tag: 'span', classes: ['tag', 'wait'] }];
  assert.equal(winningDecl(sidebarAll, badge, 'margin-bottom'), undefined);
  assert.equal(winningDecl(sidebarAll, dot, 'margin-bottom'), undefined);
  assert.equal(winningDecl(sidebarAll, tag, 'margin-bottom'), undefined);
  assert.equal(winningDecl(readerRules, readerTag, 'margin-bottom'), undefined);
  const warnParagraph: CascadeEl[] = [body, { tag: 'p', classes: ['wait'] }];
  assert.equal(winningDecl(readerRules, warnParagraph, 'margin-bottom'), '10px');
});

test('selected sidebar rows and lỗi rows keep WCAG AA contrast in every theme', () => {
  const themeCss = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const rules = [...cascadeRules(themeCss, 0), ...cascadeRules(sidebarCss, 100000)];
  const body: CascadeEl = { tag: 'body', classes: [] };
  const dayButton = (current: boolean): CascadeEl => ({
    tag: 'button',
    classes: ['nv', 'lr-day'],
    attrs: current ? { 'aria-current': 'true' } : {},
  });
  const fileButton = (current: boolean): CascadeEl => ({
    tag: 'button',
    classes: ['nv', 'lr-file'],
    attrs: current ? { 'aria-current': 'true' } : {},
  });
  const cases: Array<[string, string, CascadeEl[]]> = [
    ['day meta', '--bg', [body, dayButton(false), { tag: 'div', classes: ['lr-meta'] }]],
    ['selected day meta', '--sel', [body, dayButton(true), { tag: 'div', classes: ['lr-meta'] }]],
    ['selected file count', '--sel', [body, fileButton(true), { tag: 'b', classes: [] }, { tag: 'span', classes: ['cnt-wrap'] }, { tag: 'span', classes: ['num'] }]],
    ['selected ok badge', '--sel', [body, dayButton(true), { tag: 'b', classes: [] }, { tag: 'span', classes: ['rstat', 'ok', 'num'] }]],
    ['selected wait badge', '--sel', [body, dayButton(true), { tag: 'b', classes: [] }, { tag: 'span', classes: ['rstat', 'wait', 'num'] }]],
    ['lỗi badge', '--bg', [body, dayButton(false), { tag: 'b', classes: [] }, { tag: 'span', classes: ['rstat', 'err', 'num'] }]],
    ['selected lỗi badge', '--sel', [body, dayButton(true), { tag: 'b', classes: [] }, { tag: 'span', classes: ['rstat', 'err', 'num'] }]],
  ];
  const themes = allThemes(themeCss);
  for (const [name, t] of Object.entries(themes)) {
    for (const [label, bgToken, chain] of cases) {
      const fg = computedProperty('color', chain, rules, t);
      const bg = colorValue(t, `var(${bgToken})`);
      const c = contrast(fg, bg);
      assert.ok(c >= 4.5, `${name}: ${label} (${fg}) on ${bgToken} (${bg}) contrast ${c.toFixed(2)} < 4.5`);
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
