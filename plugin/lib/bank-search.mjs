import { cfg } from '../../bin/infra/config.mjs';
import { invalid } from './clip.mjs';
import { mask } from './mask.mjs';
import { listBankFiles, readBankFile } from './bank-list.mjs';

const MAX_QUERY = 200;
const CONTEXT = 35;
const AFTER = 90;

/** Files whose path, name or text hold the query (case-insensitive, on masked text); name hits come first. */
export function bankSearch(/** @type {unknown} */ input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const q = typeof a.q === 'string' ? a.q.trim().toLowerCase() : '';
  if (!q || q.length > MAX_QUERY) throw invalid('bankSearch: bad q');
  const hits = listBankFiles().flatMap(f => {
    const { fm, body } = readBankFile(f.path);
    const text = mask(body).replace(/\s+/g, ' ').trim();
    const summary = mask(typeof fm.summary === 'string' ? fm.summary : '');
    const named = `${f.path} ${f.name}`.toLowerCase().includes(q);
    const at = text.toLowerCase().indexOf(q);
    if (!named && at < 0) return [];
    const row = { path: f.path, kind: f.kind, group: f.group, repo: f.repo, name: f.name, summary };
    const snippet = at < 0 ? { before: summary, hit: '', after: '' } : { before: text.slice(Math.max(0, at - CONTEXT), at), hit: text.slice(at, at + q.length), after: text.slice(at + q.length, at + q.length + AFTER) };
    return [{ named, row: { ...row, ...snippet } }];
  }).sort((x, y) => Number(y.named) - Number(x.named));
  return { total: hits.length, results: hits.slice(0, cfg('plugin.search_results_max')).map(h => h.row) };
}
