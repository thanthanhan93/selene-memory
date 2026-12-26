// Guard view entity: the one owner of the derived views of a guard (signal counts, versions).

const list = (v: unknown): string[] => v == null || v === '' ? [] : ([] as unknown[]).concat(v).map(String);
export const eventsOf = (fm: Record<string, unknown> | null | undefined) => list(fm?.event);

export function findGuard<T extends { id: string; scope: string }>(guards: T[], id: string, scope = ''): { guard: T; error?: '' } | { error: 'unknown'; guard?: undefined } | { error: 'ambiguous'; scopes: string[]; guard?: undefined } {
  const hits = guards.filter(g => g.id === id && (!scope || g.scope === scope));
  if (hits.length === 1) return { guard: hits[0] };
  if (hits.length === 0) return { error: 'unknown' };
  return { error: 'ambiguous', scopes: hits.map(g => g.scope) };
}

interface SignalRec { guard?: unknown; version?: string; kind?: string; ts?: unknown }
const mine = (recs: unknown[], id: string): SignalRec[] => (recs.filter(r => r && typeof r === 'object' && typeof (r as SignalRec).guard === 'string' && (r as SignalRec).guard === id)) as SignalRec[];

export function tally(recs: unknown, id: string, version?: string) {
  const t = { runs: 0, fires: 0, errors: 0, last: '' };
  const kinds: Record<string, 'runs' | 'errors'> = { run: 'runs', error: 'errors' };
  for (const r of mine(Array.isArray(recs) ? recs : [], id)) {
    if (version !== undefined && (r.version || '?') !== version) continue;
    if (r.kind === 'fire') {
      t.fires++;
      if (typeof r.ts === 'string' && r.ts > t.last) t.last = r.ts;
    } else if (kinds[r.kind as string]) t[kinds[r.kind as string]]++;
  }
  return t;
}

export function byVersion(recs: unknown, id: string) {
  const first = new Map<string, string>();
  for (const r of mine(Array.isArray(recs) ? recs : [], id)) {
    const v = r.version || '?', ts = typeof r.ts === 'string' ? r.ts : '';
    if (!first.has(v) || ts < (first.get(v) as string)) first.set(v, ts);
  }
  return [...first.entries()]
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([version]) => ({ version, ...tally(recs, id, version) }));
}
