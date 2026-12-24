// Guard match prefilter: owns the `match-*` field names and the prefilter semantics. Used by: bin/feature/guard/guard-check.mjs, guard dispatcher.
import { relative, matchesGlob } from 'node:path';
import { MATCH_KEYS } from './guard.mjs';
export { MATCH_KEYS } from './guard.mjs';

/** @typedef {Record<string, unknown>} GuardFrontmatter */
/** @typedef {{ tool_name?: unknown, tool_input?: Record<string, unknown>, cwd?: unknown, prompt?: unknown }} GuardEvent */

/** @param {GuardFrontmatter | null | undefined} fm @param {string} k @returns {string[]} */
const vals = (fm, k) => /** @type {string[]} */ (/** @type {unknown[]} */ ([]).concat(fm?.[k] ?? []).filter(v => typeof v === 'string' && v !== ''));
/** @param {unknown} v */
const str = v => (typeof v === 'string' ? v : undefined);
/** @param {GuardEvent} event @returns {Record<string, unknown>} */
const input = event => (event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {});

/** @param {GuardEvent} event */
const pathOf = event => {
  const i = input(event);
  return /** @type {string | undefined} */ ([i.file_path, i.path, i.notebook_path].find(v => typeof v === 'string'));
};
/** @param {GuardEvent} event @returns {string[]} */
const texts = event => {
  const i = input(event);
  const edits = Array.isArray(i.edits) ? i.edits.map(/** @param {Record<string, unknown> | null | undefined} e */ e => e?.new_string) : [];
  return /** @type {string[]} */ ([i.content, i.new_string, ...edits, event.prompt].filter(v => typeof v === 'string'));
};

/** @type {Record<string, (event: GuardEvent, vs: string[]) => boolean>} */
const test = {
  'match-tool': (event, vs) => typeof event.tool_name === 'string' && vs.includes(event.tool_name),
  'match-path': (event, vs) => {
    const p = pathOf(event);
    if (p === undefined) return false;
    const forms = [p];
    if (typeof event.cwd === 'string') forms.push(relative(event.cwd, p));
    return vs.some(g => forms.some(f => matchesGlob(f, g)));
  },
  'match-command': (event, vs) => {
    const c = str(input(event).command);
    return c !== undefined && vs.some(r => new RegExp(r).test(c));
  },
  'match-content': (event, vs) => {
    const ts = texts(event);
    return vs.some(r => { const re = new RegExp(r); return ts.some(t => re.test(t)); });
  },
};

/** @param {GuardFrontmatter | null | undefined} fm */
export const hasMatch = fm => MATCH_KEYS.some(k => vals(fm, k).length > 0);

/** @param {GuardFrontmatter | null | undefined} fm @param {unknown} event */
export function matchGuard(fm, event) {
  if (!event || typeof event !== 'object') return false;
  return MATCH_KEYS.every(k => {
    const vs = vals(fm, k);
    if (!vs.length) return true;
    try { return test[k](/** @type {GuardEvent} */ (event), vs); } catch { return false; }
  });
}

/** @param {GuardFrontmatter | null | undefined} fm */
export const matchError = fm => {
  const unknown = Object.keys(fm ?? {}).find(k => k.startsWith('match') && !MATCH_KEYS.includes(k));
  if (unknown) return `unknown-match-key:${unknown}`;
  for (const k of ['match-command', 'match-content']) {
    for (const v of vals(fm, k)) {
      try { new RegExp(v); } catch { return `bad-regex:${k}`; }
    }
  }
  return '';
};
