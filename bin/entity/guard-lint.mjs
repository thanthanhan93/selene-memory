// Guard lint: the one owner of the GUARD.md lint messages. Used by: bank check.
import { basename } from 'node:path';
import { GUARD_FILE, CELLS, UNROUTED, EVENTS, EFFECTS, MATCH_KEYS, GUARD_ID_RE, GUARD_ID_MAX, GUARD_BODY_MAX } from './guard.mjs';
import { fieldProblems } from './note.mjs';
import { hasMatch } from './guard-match.mjs';
import { DATE_RE } from '../infra/time.mjs';

const REQUIRED = ['id', 'behaviour', 'fact', 'source', 'created', 'event', 'effect'];
/** @param {unknown} v @returns {string[]} */
const list = v => v == null || v === '' ? [] : /** @type {unknown[]} */ ([]).concat(v).map(String);

/** @param {unknown} line */
function checkWitnessLine(line) {
  const s = String(line ?? '').trim();
  if (!s) return 'empty';
  if (/CORRECTS/.test(s)) return 'corrects';
  if (/^user order\b/i.test(s)) return 'ok';
  if (/^(Lessons|Failures):/.test(s) && /["“]/.test(s)) return 'ok';
  return 'not-witness';
}

/** @param {unknown} source @returns {string} */
export function witnessProblem(source) {
  if (Array.isArray(source)) {
    if (!source.length) return 'source is empty';
    const joined = source.map(x => String(x ?? '')).join(' ').trim();
    if (!joined) return 'source is empty';
    const verdicts = source.map(checkWitnessLine);
    if (verdicts.includes('corrects')) return 'a CORRECTS line is not a witness';
    if (verdicts.includes('ok')) return '';
    return witnessProblem(joined);
  }
  const s = String(source ?? '').trim();
  if (!s) return 'source is empty';
  if (/^user order\b/i.test(s)) return '';
  if (/CORRECTS/.test(s)) return 'a CORRECTS line is not a witness';
  if (/^(Lessons|Failures):/.test(s) && /["“]/.test(s)) return '';
  return 'source must be a user order or a Lessons:/Failures: line with a user quote';
}

/** @param {string} rel @param {Record<string, unknown> | null | undefined} fm @param {unknown} body @param {boolean} [hasCheck] */
export function guardProblems(rel, fm, body, hasCheck = false) {
  const bad = [], warn = /** @type {string[]} */ ([]), P = /** @param {string} m */ m => `${rel}: ${m}`;
  if (!fm) return { bad: fieldProblems(rel, fm, REQUIRED), warn };
  bad.push(...fieldProblems(rel, fm, REQUIRED));
  if (fm.source != null && fm.source !== '') { const w = witnessProblem(fm.source); if (w) bad.push(P(`source is not a witness (${w})`)); }

  if (fm.id) {
    const id = String(fm.id);
    if (id !== basename(rel)) bad.push(P(`id '${id}' must equal the folder name '${basename(rel)}'`));
    if (!GUARD_ID_RE.test(id)) bad.push(P(`id '${id}' must be a slug (lowercase letters, digits, single hyphens)`));
    if (id.length > GUARD_ID_MAX) bad.push(P(`id is longer than ${GUARD_ID_MAX} characters`));
  }
  if (fm.created && !DATE_RE.test(String(fm.created))) bad.push(P(`created '${fm.created}' must be YYYY-MM-DD`));

  /** @param {string} key @param {string[]} known */
  const names = (key, known) => {
    const vs = list(fm[key]);
    if (Array.isArray(fm[key]) && vs.length === 0) bad.push(P(`${key} list is empty`));
    for (const v of vs) if (!known.includes(v)) bad.push(P(`unknown ${key} '${v}'`));
    return vs.filter(v => known.includes(v));
  };
  const events = names('event', EVENTS);
  const effects = names('effect', EFFECTS);
  if (list(fm.effect).length > 1) bad.push(P(`more than one effect (${list(fm.effect).join(', ')}); a guard has exactly one`));

  for (const k of Object.keys(fm)) if (k.startsWith('match') && !MATCH_KEYS.includes(k)) bad.push(P(`unknown match key '${k}'`));
  for (const k of ['match-command', 'match-content']) {
    for (const v of list(fm[k])) {
      try { new RegExp(v); } catch { bad.push(P(`${k} is not a valid regex`)); break; }
    }
  }
  if (!hasMatch(fm) && !hasCheck) bad.push(P('neither a match key nor check.mjs'));

  for (const event of events) {
    for (const effect of effects) {
      if (!/** @type {Record<string, string[]>} */ (CELLS)[event].includes(effect)) bad.push(P(`${event} ${effect} is not a routed cell`));
    }
  }
  for (const u of UNROUTED) if (events.includes(u.moment) && effects.includes(u.effect)) warn.push(P(`${u.moment} ${u.effect} is not routed on ${u.cli}`));

  if ('cli' in fm) warn.push(P('cli is ignored: one declaration runs on every CLI'));

  const text = String(body ?? '').trim();
  if (!text) bad.push(P('message body is empty'));
  else if (text.length > GUARD_BODY_MAX) bad.push(P(`message body is over ${GUARD_BODY_MAX} characters`));
  return { bad, warn };
}

/** @typedef {{ id: string, scope: string }} GuardRef */
/** @param {GuardRef[]} guards @param {GuardRef[]} bare @param {string[]} inScope */
export function folderProblems(guards, bare, inScope) {
  const bad = [], at = /** @param {GuardRef} g */ g => `guards/${g.scope}/${g.id}`;
  for (const g of guards) {
    if (!inScope.includes(g.scope)) continue;
    const others = guards.filter(o => o.id === g.id && o.scope !== g.scope);
    if (others.length) bad.push(`${at(g)}: id also used by ${others.map(at).join(', ')}; an id is unique across scopes`);
  }
  for (const f of bare) if (inScope.includes(f.scope)) bad.push(`${at(f)}: no ${GUARD_FILE}; the dispatcher cannot read this guard folder`);
  return bad;
}
