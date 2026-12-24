// Guard view entity: the one owner of the derived views of a guard (signal counts, versions); used by guard list and show.

/** @param {unknown} v @returns {string[]} */
const list = v => v == null || v === '' ? [] : /** @type {unknown[]} */ ([]).concat(v).map(String);
/** @param {Record<string, unknown> | null | undefined} fm */
export const eventsOf = fm => list(fm?.event);

/** @template {{ id: string, scope: string }} T @param {T[]} guards @param {string} id @param {string} [scope] @returns {{ guard: T, error?: '' } | { error: 'unknown', guard?: undefined } | { error: 'ambiguous', scopes: string[], guard?: undefined }} */
export function findGuard(guards, id, scope = '') {
  const hits = guards.filter(g => g.id === id && (!scope || g.scope === scope));
  if (hits.length === 1) return { guard: hits[0] };
  if (hits.length === 0) return { error: 'unknown' };
  return { error: 'ambiguous', scopes: hits.map(g => g.scope) };
}

/** @typedef {{ guard?: unknown, version?: string, kind?: string, ts?: unknown }} SignalRec */
/** @param {unknown[]} recs @param {string} id @returns {SignalRec[]} */
const mine = (recs, id) => /** @type {SignalRec[]} */ (recs.filter(r => r && typeof r === 'object' && typeof (/** @type {SignalRec} */ (r)).guard === 'string' && (/** @type {SignalRec} */ (r)).guard === id));

/** @param {unknown} recs @param {string} id @param {string} [version] */
export function tally(recs, id, version) {
  const t = { runs: 0, fires: 0, errors: 0, last: '' };
  /** @type {Record<string, 'runs' | 'errors'>} */
  const kinds = { run: 'runs', error: 'errors' };
  for (const r of mine(Array.isArray(recs) ? recs : [], id)) {
    if (version !== undefined && (r.version || '?') !== version) continue;
    if (r.kind === 'fire') {
      t.fires++;
      if (typeof r.ts === 'string' && r.ts > t.last) t.last = r.ts;
    } else if (kinds[/** @type {string} */ (r.kind)]) t[kinds[/** @type {string} */ (r.kind)]]++;
  }
  return t;
}

/** @param {unknown} recs @param {string} id */
export function byVersion(recs, id) {
  /** @type {Map<string, string>} */
  const first = new Map();
  for (const r of mine(Array.isArray(recs) ? recs : [], id)) {
    const v = r.version || '?', ts = typeof r.ts === 'string' ? r.ts : '';
    if (!first.has(v) || ts < /** @type {string} */ (first.get(v))) first.set(v, ts);
  }
  return [...first.entries()]
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([version]) => ({ version, ...tally(recs, id, version) }));
}
