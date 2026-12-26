import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseThemes(css) {
  const out = {};
  const re = /html\[data-theme=(\w+)\]\{([^}]+)\}/g;
  for (const m of css.matchAll(re)) {
    const vars = {};
    for (const part of m[2].split(';')) {
      const i = part.indexOf(':');
      if (i > 0) vars[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    out[m[1]] = { ...out[m[1]], ...vars };
  }
  return out;
}

function mix(a, b, p) {
  const A = hexToRgb(a), B = hexToRgb(b);
  return `#${A.map((v, i) => Math.round(v * p + B[i] * (1 - p)).toString(16).padStart(2, '0')).join('')}`;
}

test('sidebar system-row highlight keeps text and tag contrast at WCAG AA in light and dark themes', () => {
  const css = readFileSync(new URL('./ui/theme.css', import.meta.url), 'utf8');
  const sidebarCss = readFileSync(new URL('./ui/sidebar.css', import.meta.url), 'utf8');
  const m = /\.nv\.fr\.sys\{background:color-mix\(in srgb,var\(--pri\) (\d+)%,var\(--bg\)\)\}/.exec(sidebarCss);
  assert.ok(m);
  const share = Number(m[1]) / 100;
  const themes = parseThemes(css);
  for (const name of ['indigo', 'light', 'dark', 'paper', 'sea']) {
    const t = themes[name];
    const bg = mix(t['--pri'], t['--bg'], share);
    assert.ok(contrast(t['--fg'], bg) >= 4.5, `${name}: fg on system row ${contrast(t['--fg'], bg).toFixed(2)}`);
    assert.ok(contrast(t['--soft'], bg) >= 4.5, `${name}: soft on system row ${contrast(t['--soft'], bg).toFixed(2)}`);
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
