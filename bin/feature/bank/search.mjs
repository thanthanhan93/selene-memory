// bank search: FTS5 (BM25) + ollama embeddings (cosine), merged by RRF. One SQLite file: $BANK/.cache/bank.db (rebuildable, self-gitignored).
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parse, FM_RE, bodyOf } from '../../infra/frontmatter.mjs';
import { knowledgeFiles, isInvalid, stripInvalidFacts } from '../../entity/note.mjs';
import { DOCS_DIR, searchSources } from '../../entity/layers.mjs';
export { knowledgeFiles };
import { cacheRoot, dbPath, initCacheDir } from '../../entity/cache.mjs';
import { BANK, NO_BANK } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { usageError } from '../../infra/help.mjs';

const embedModel = () => cfg('external.embed_model');

/** @typedef {(texts: string[], opts?: { timeoutMs?: number, model?: string }) => Promise<number[][]>} EmbedFn */
/** @typedef {(msg: string) => void} WarnFn */
/** @typedef {{ path: string, via: 'fts' | 'sem' | 'fts+sem', score: number, summary: string, cos?: number, bm25?: number, snippet: string }} SearchHit */
/** @typedef {{ mode: string, status: string, hits: SearchHit[] }} SearchResult */
/** @typedef {{ k?: number, mode?: 'hybrid' | 'fts' | 'sem', embed?: EmbedFn, model?: string, warn?: WarnFn, budgetMs?: number }} SearchOpts */

/** @param {string[]} texts @param {{ timeoutMs?: number, model?: string }} [opts] */
async function ollamaEmbed(texts, { timeoutMs, model = embedModel() } = {}) {
  const host = cfg('external.ollama_host').replace(/\/$/, '');
  const base = /^https?:\/\//.test(host) ? host : `http://${host}`;
  const h = (() => { try { return new URL(base).hostname; } catch { return ''; } })();
  if (!(h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h))) throw Object.assign(new Error('OLLAMA_HOST not loopback'), { code: 'NOT_LOOPBACK' });
  const batch = cfg('search.embed_batch_count');
  const end = Date.now() + /** @type {number} */ (timeoutMs), out = [];
  for (let i = 0; i < texts.length; i += batch) {
    const part = texts.slice(i, i + batch), left = end - Date.now();
    if (left <= 0) throw new Error('embed: timeout');
    const r = await fetch(`${base}/api/embed`, { method: 'POST', signal: AbortSignal.timeout(left), body: JSON.stringify({ model, input: part }) });
    if (!r.ok) throw new Error(`ollama ${r.status}`);
    const e = (await r.json()).embeddings;
    if (e?.length !== part.length) throw new Error('ollama: bad embeddings reply');
    out.push(...e);
  }
  return out;
}

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
function cosine(a, b) {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : 0;
}

export const VI_ONLY = 'vi-only';
const SYLLABLE = /^(ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnprstvx])?(uye|uya|ieu|uoi|uou|oai|oay|oeo|uay|ia|ie|ua|uo|ai|ao|au|ay|eo|eu|iu|oa|oe|oi|ui|uy|ue|[aeiouy])(ch|ng|nh|c|m|n|p|t)?$/;
const TECH = new Set('git ui map api tag log app bot cli bin top pin hit chat sem'.split(' '));
// eslint-disable-next-line no-control-regex -- detects non-ASCII characters for language classification
const wordsOf = (/** @type {string} */ q) => String(q).match(/[\p{L}\p{N}]+/gu) || [], nonAscii = (/** @type {string} */ w) => /[^\x00-\x7f]/.test(w);
const orAll = (/** @type {string[]} */ ws) => ws.map(w => `"${w}"`).join(' OR ');
export const ftsQuery = (/** @type {string} */ q) => {
  const ws = wordsOf(q), vi = ws.some(nonAscii);
  const en = ws.filter(w => !nonAscii(w) && !(vi && w === w.toLowerCase() && !TECH.has(w) && SYLLABLE.test(w)));
  if (en.length) return orAll(en.length < ws.length ? en : ws);
  return vi ? VI_ONLY : orAll(ws);
};

export const hasTerms = (/** @type {string} */ q) => (String(q).match(/[\p{L}\p{N}]+/gu) || []).some(w => !/^(AND|OR|NOT|NEAR)$/.test(w));

/** @param {string[][]} lists */
export function rrf(lists) {
  const s = new Map(), rrfK = cfg('search.rrf_k_count');
  for (const l of lists) l.forEach((p, i) => s.set(p, (s.get(p) || 0) + 1 / (rrfK + i + 1)));
  return [...s].sort((a, b) => b[1] - a[1]).map(([path, score]) => ({ path, score }));
}

const summaryOf = (/** @type {string} */ t) => { const m = t.match(FM_RE); const s = m && m[1].match(/^summary:\s*(.*)$/m); return s ? s[1].trim().replace(/^["']|["']$/g, '') : ''; };
const oneLine = (/** @type {unknown} */ s, n = 140) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const headOf = (/** @type {string} */ c) => oneLine(bodyOf(c).split('\n').find(l => l.trim()) || '');
/** @param {string} bank @param {string} path @param {string} query */
function snippetOf(bank, path, query) {
  let body; try { body = bodyOf(stripInvalidFacts(readFileSync(join(bank, path), 'utf8'))); } catch { return ''; }
  const low = body.toLowerCase();
  const at = Math.min(...(String(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).map(w => low.indexOf(w)).filter(i => i >= 0), Infinity);
  return at === Infinity ? headOf(body) : oneLine(body.slice(Math.max(0, at - 50)));
}
const vecBlob = (/** @type {number[]} */ v) => new Uint8Array(Float32Array.from(v).buffer);
const blobVec = (/** @type {Uint8Array} */ b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** @param {string} text */
export function chunkNote(text) {
  const minChunk = cfg('search.chunk_min_chars'), window = cfg('search.chunk_window_chars');
  const secs = [];
  for (const line of text.split('\n')) {
    if (/^#{1,6}\s/.test(line) && secs.length) secs.push(line); else if (secs.length) secs[secs.length - 1] += '\n' + line; else secs.push(line);
  }
  const merged = [];
  for (const sec of secs) { if (merged.length && merged[merged.length - 1].length < minChunk) merged[merged.length - 1] += '\n' + sec; else merged.push(sec); }
  const out = [];
  for (const m of merged) { if (m.length <= window) out.push(m); else for (let i = 0; i < m.length; i += window) out.push(m.slice(i, i + window)); }
  return out.filter(c => c.trim());
}

const isBusy = (/** @type {Error} */ e) => /locked|busy/i.test(e.message);
const isCorrupt = (/** @type {Error} */ e) => /not a database|malformed|corrupt|no such (column|table)|no column named/i.test(e.message);
const NO_WRITE = /unable to open|readonly|read-only|EACCES|EPERM|EROFS|permission|disk I\/O/i;

const schema = (/** @type {DatabaseSync} */ db) => db.exec(`CREATE TABLE IF NOT EXISTS notes(path TEXT PRIMARY KEY, hash TEXT, summary TEXT);
  CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(path UNINDEXED, summary, body, tokenize="porter unicode61 remove_diacritics 2");
  CREATE TABLE IF NOT EXISTS vecs(path TEXT, chunk INTEGER, model TEXT, dim INTEGER, vec BLOB, head TEXT, PRIMARY KEY(path, chunk))`);

// First-open races (WAL switch, schema create on a fresh file) can return "locked" without honouring busy_timeout, so busy errors are retried for up to ~5 s.
/** @param {string} bank @param {WarnFn} warn */
function open(bank, warn) {
  const maxRetries = cfg('search.busy_retry_count');
  for (let i = 0; ; i++) {
    try { return open1(bank, warn); }
    catch (e) { const err = /** @type {Error} */ (e); if (!isBusy(err) || i >= maxRetries) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, cfg('timeouts.search_busy_retry_ms')); }
  }
}
/** @param {string} bank @param {WarnFn} warn */
function open1(bank, warn) {
  let db;
  try {
    initCacheDir(bank, { ignoreGitignoreError: true });
    db = new DatabaseSync(dbPath(bank));
    db.exec(`PRAGMA busy_timeout=${cfg('timeouts.sqlite_busy_ms')}`); db.exec('PRAGMA journal_mode=WAL'); schema(db);
    db.exec('BEGIN IMMEDIATE'); db.exec('COMMIT');
  } catch (e) {
    try { db?.close(); } catch { }
    const err = /** @type {Error} */ (e);
    if (isCorrupt(err) || isBusy(err) || !NO_WRITE.test(err.message)) throw e;
    warn(`bank: search: cache not writable (${err.message}); using an in-memory index for this call`);
    db = new DatabaseSync(':memory:'); schema(db);
  }
  return db;
}

const tx = (/** @type {DatabaseSync} */ db, /** @type {() => void} */ fn) => { db.exec('BEGIN IMMEDIATE'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } };

/** @param {DatabaseSync} db @param {string} bank */
function syncNotes(db, bank) {
  const have = new Map(/** @type {{ path: string, hash: string }[]} */ (db.prepare('SELECT path, hash FROM notes').all()).map(r => [r.path, r.hash]));
  const seen = new Set();
  for (const path of searchSources(bank)) {
    let text; try { text = readFileSync(join(bank, path), 'utf8'); } catch { continue; }
    if (isInvalid(parse(text).fm)) continue;
    const rawBody = bodyOf(text).trim();
    const indexedText = stripInvalidFacts(text);
    const liveBody = bodyOf(indexedText).replace(/^#{1,6}\s.*$/gm, '').trim();
    if (rawBody && !liveBody) continue;
    seen.add(path);
    const hash = createHash('sha1').update(text).digest('hex');
    if (have.get(path) === hash) continue;
    const summary = summaryOf(text) || (path.startsWith(`${DOCS_DIR}/`) ? bodyOf(text).match(/^# +(.+)$/m)?.[1].trim() || basename(path) : '');
    tx(db, () => {
      db.prepare('DELETE FROM fts WHERE path=?').run(path); db.prepare('DELETE FROM vecs WHERE path=?').run(path);
      db.prepare('INSERT INTO fts(path, summary, body) VALUES(?,?,?)').run(path, summary, indexedText);
      db.prepare('INSERT OR REPLACE INTO notes(path, hash, summary) VALUES(?,?,?)').run(path, hash, summary);
    });
  }
  for (const p of have.keys()) if (!seen.has(p)) tx(db, () => { for (const t of ['fts', 'notes', 'vecs']) db.prepare(`DELETE FROM ${t} WHERE path=?`).run(p); });
}

/** @param {DatabaseSync} db @param {string} bank @param {(texts: string[]) => Promise<number[][]>} embed @param {string} model @param {Set<string>} [empty] */
async function syncVecs(db, bank, embed, model, empty = new Set()) {
  const stored = /** @type {{ dim: number } | undefined} */ (db.prepare('SELECT dim FROM vecs WHERE model=? LIMIT 1').get(model))?.dim;
  tx(db, () => db.prepare('DELETE FROM vecs WHERE model<>?').run(model));
  const todo = /** @type {{ path: string }[]} */ (db.prepare('SELECT path FROM notes WHERE path NOT IN (SELECT path FROM vecs)').all()).map(r => r.path);
  /** @type {{ path: string, chunks: string[] }[]} */ let group = []; let size = 0;
  const flush = async () => {
    if (!group.length) return;
    const vs = await embed(group.flatMap(g => g.chunks));
    const dim = stored ?? vs[0].length;
    if (vs.some(v => v.length !== dim)) throw new Error('embed: dimension mismatch');
    let o = 0;
    for (const g of group) {
      const mine = vs.slice(o, o += g.chunks.length);
      tx(db, () => mine.forEach((v, c) => db.prepare('INSERT OR REPLACE INTO vecs(path, chunk, model, dim, vec, head) VALUES(?,?,?,?,?,?)').run(g.path, c, model, v.length, vecBlob(v), headOf(g.chunks[c]))));
    }
    group = []; size = 0;
  };
  const batch = cfg('search.embed_batch_count');
  for (const p of todo) {
    let text; try { text = readFileSync(join(bank, p), 'utf8'); } catch { continue; }
    const chunks = chunkNote(stripInvalidFacts(text)); if (!chunks.length) { empty.add(p); continue; }
    if (size && size + chunks.length > batch) await flush();
    group.push({ path: p, chunks }); size += chunks.length;
  }
  await flush();
}

/** @param {EmbedFn} embed @returns {EmbedFn} */
const checked = embed => async (texts, o) => {
  const vs = await embed(texts, o);
  if (!Array.isArray(vs) || vs.length !== texts.length || vs.some(v => !(Array.isArray(v) || ArrayBuffer.isView(v)) || !/** @type {{ length: number }} */ (v).length || Array.prototype.some.call(v, /** @param {unknown} x */ x => typeof x !== 'number' || !Number.isFinite(x)))) throw new Error('embed: invalid vectors');
  if (vs.length && vs.some(v => v.length !== vs[0].length)) throw new Error('embed: dimension mismatch');
  return vs;
};

const budgetError = () => Object.assign(new Error('embed budget spent'), { code: 'BUDGET' });
/** @param {EmbedFn} embed @param {string} model @param {number} ms @returns {(texts: string[]) => Promise<number[][]>} */
const budgeted = (embed, model, ms) => {
  const end = Date.now() + ms;
  return async texts => {
    const left = end - Date.now(); if (left <= 0) throw budgetError();
    /** @type {ReturnType<typeof setTimeout> | undefined} */ let t;
    const timer = new Promise((_, rej) => { t = setTimeout(() => rej(budgetError()), left); });
    try { return await Promise.race([embed(texts, { timeoutMs: left, model }), timer]); } finally { clearTimeout(t); }
  };
};

/** @param {string} bank @param {string} query @param {Required<SearchOpts>} opts @returns {Promise<SearchResult>} */
async function runQuery(bank, query, { k, mode, embed, model, warn, budgetMs }) {
  const db = open(bank, warn);
  try {
    try { syncNotes(db, bank); } catch (e) { const err = /** @type {Error} */ (e); if (!isBusy(err)) throw e; warn(`bank: search: index busy (${err.message}); using existing index`); }
    const fq = ftsQuery(query); if (!fq || !hasTerms(query)) return { mode, status: '', hits: [] };
    const q = fq === VI_ONLY ? orAll(wordsOf(query)) : fq;
    const summaries = new Map(/** @type {{ path: string, summary: string }[]} */ (db.prepare('SELECT path, summary FROM notes').all()).map(r => [r.path, r.summary]));
    /** @type {Map<string, { cos: number, head: string }> | null} */ let sem = null; let status = '';
    /** @type {Set<string>} */ const empty = new Set();
    if (mode !== 'fts') {
      const emb = budgeted(checked(embed), model, budgetMs);
      try {
        const [qv] = await emb([String(query)]);
        const storedDim = /** @type {{ dim: number } | undefined} */ (db.prepare('SELECT dim FROM vecs WHERE model=? LIMIT 1').get(model))?.dim;
        if (storedDim !== undefined && qv.length !== storedDim) throw new Error('embed: dimension mismatch');
        try { await syncVecs(db, bank, emb, model, empty); }
        catch (e) { const err = /** @type {Error} */ (e); if (isCorrupt(err) || /dimension mismatch/.test(err.message)) throw e; warn(`bank: search: embedding stopped (${err.message}); notes not yet embedded are retried next call`); }
        sem = new Map();
        for (const r of /** @type {{ path: string, dim: number, vec: Uint8Array, head: string }[]} */ (db.prepare('SELECT path, dim, vec, head FROM vecs WHERE model=?').all(model))) {
          if (r.dim !== qv.length) throw new Error('embed: dimension mismatch');
          const cos = cosine(qv, blobVec(r.vec)); if (cos > (sem.get(r.path)?.cos ?? -2)) sem.set(r.path, { cos, head: r.head });
        }
        const missing = /** @type {{ path: string }[]} */ (db.prepare('SELECT path FROM notes WHERE path NOT IN (SELECT path FROM vecs WHERE model=?)').all(model)).filter(r => !empty.has(r.path)).length;
        if (missing) status = `${mode} (partial index: ${missing} notes not embedded)`;
      } catch (e) {
        const err = /** @type {Error & { code?: string }} */ (e);
        if (isCorrupt(err)) throw e;
        warn(`bank: search: embeddings unavailable (${err.message}); keyword only`); mode = 'fts'; sem = null; status = `fts-only (${err.code === 'NOT_LOOPBACK' ? err.message : `embeddings unavailable: ${err.message}`})`;
      }
    }
    const skipFts = fq === VI_ONLY && mode === 'hybrid' && sem;
    const topN = cfg('search.candidate_pool_count'), minCos = cfg('search.min_cosine_similarity');
    const fmap = new Map(mode === 'sem' || skipFts ? [] : /** @type {{ path: string, r: number, s: number }[]} */ (db.prepare("SELECT path, bm25(fts, 0, 5, 1) r, 0 s FROM fts WHERE fts MATCH ? ORDER BY r LIMIT ?").all(q, topN)).map(r => [r.path, { bm25: -r.r, snippet: '' }]));
    const semList = sem ? [...sem].filter(([, v]) => v.cos >= minCos).sort((a, b) => b[1].cos - a[1].cos).slice(0, topN).map(x => x[0]) : [];
    const inSem = new Set(semList);
    const ranked = mode === 'sem' ? semList.map(path => ({ path, score: /** @type {{ cos: number }} */ (/** @type {Map<string, { cos: number, head: string }>} */ (sem).get(path)).cos }))
      : mode === 'fts' ? [...fmap].map(([path, v]) => ({ path, score: v.bm25 }))
      : rrf([[...fmap.keys()], semList]);
    const hits = ranked.slice(0, k).map(h => {
      const f = fmap.get(h.path), v = sem?.get(h.path);
      const o = /** @type {SearchHit} */ ({ path: h.path, via: f && inSem.has(h.path) ? 'fts+sem' : f ? 'fts' : 'sem', score: h.score, summary: oneLine(summaries.get(h.path), 1e4) });
      if (v) o.cos = v.cos;
      if (f) o.bm25 = f.bm25;
      o.snippet = f ? snippetOf(bank, h.path, query) : oneLine(v?.head);
      return o;
    });
    return { mode, status, hits };
  } finally { db.close(); }
}

/** @template T @param {string} bank @param {WarnFn} warn @param {() => Promise<T>} fn @returns {Promise<T>} */
async function withRebuild(bank, warn, fn) {
  try { return await fn(); }
  catch (e) {
    const err = /** @type {Error} */ (e);
    if (!isCorrupt(err)) throw e;
    warn('bank: search: cache corrupt or outdated; rebuilding');
    for (const f of ['bank.db', 'bank.db-wal', 'bank.db-shm']) rmSync(join(cacheRoot(bank), f), { force: true });
    return fn();
  }
}

/** @param {string} bank @param {string} query @param {SearchOpts} [opts] @returns {Promise<SearchResult>} */
export async function searchFull(bank, query, { k = cfg('search.default_k_count'), mode = 'hybrid', embed = ollamaEmbed, model = embedModel(), warn = m => console.error(m), budgetMs = cfg('timeouts.embed_budget_ms') } = {}) {
  const o = { k, mode, embed, model, warn, budgetMs };
  return withRebuild(bank, warn, () => runQuery(bank, query, o));
}
/** @param {string} bank @param {string} query @param {SearchOpts} [opts] */
export const search = async (bank, query, opts) => (await searchFull(bank, query, opts)).hits;

/** @param {string} bank @param {{ embed?: EmbedFn, model?: string, warn?: WarnFn }} [opts] */
export async function indexAll(bank, { embed = ollamaEmbed, model = embedModel(), warn = m => console.error(m) } = {}) {
  return withRebuild(bank, warn, async () => {
    const db = open(bank, warn);
    try {
      syncNotes(db, bank);
      const emb = checked(embed);
      try { await syncVecs(db, bank, t => emb(t, { timeoutMs: cfg('timeouts.embed_index_ms'), model }), model); }
      catch (e) { const err = /** @type {Error} */ (e); if (isCorrupt(err)) throw e; warn(`bank: search: embedding stopped (${err.message}); rerun --index to retry`); }
      return { notes: /** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM notes').get()).n, chunks: /** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM vecs WHERE model=?').get(model)).n };
    } finally { db.close(); }
  });
}

const strength = (/** @type {SearchHit} */ h) => h.via.includes('sem') && h.cos !== undefined ? `cos=${h.cos.toFixed(3)}` : `bm25=${Math.abs(/** @type {number} */ (h.bm25)).toFixed(2)}`;
/** @param {{ status: string, hits: SearchHit[] }} res */
export const formatPlain = ({ status, hits }) => [
  ...(status ? [`# mode: ${status}`] : []),
  ...(hits.length ? hits.flatMap(h => [`${h.path}\t${h.via}\t${strength(h)}\t${h.summary}`, `  > ${h.snippet}`]) : ['# no matches']),
].join('\n');

const FLAGS = new Set(['--k', '--fts-only', '--sem-only', '--json', '--index']);

/** @param {string[]} args */
export async function searchMain([sub, ...rest]) {
  const a = [sub, ...rest].filter(x => x !== undefined), ki = a.indexOf('--k');
  const unknown = a.find(x => x.startsWith('--') && !FLAGS.has(x));
  if (unknown) { console.error(usageError('search', `bank: search: unknown flag ${unknown}`)); return 2; }
  const defaultK = cfg('search.default_k_count');
  let k = defaultK;
  if (ki >= 0) { const v = a[ki + 1]; if (/^\d+$/.test(v ?? '') && +v >= 1) k = +v; else console.error(`bank: search: --k needs an integer >= 1 (got ${v ?? 'nothing'}); using ${defaultK}`); }
  const q = a.filter((x, i) => !x.startsWith('--') && !(ki >= 0 && i === ki + 1)).join(' ');
  const mode = a.includes('--fts-only') ? 'fts' : a.includes('--sem-only') ? 'sem' : 'hybrid';
  if (!existsSync(BANK)) { console.error(NO_BANK); return 2; }
  try {
    if (a.includes('--index')) { const r = await indexAll(BANK); console.log(`indexed ${r.notes} notes, ${r.chunks} chunks embedded`); return 0; }
    if (!hasTerms(q)) { console.error(usageError('search', 'usage: bank search <terms...> [--k N] [--fts-only|--sem-only] [--json] | bank search --index')); return 2; }
    const r = await searchFull(BANK, q, { k, mode });
    if (a.includes('--json')) console.log(JSON.stringify({ mode: r.mode, status: r.status, results: r.hits }));
    else console.log(formatPlain(r));
  } catch (e) { const err = /** @type {Error} */ (e); console.error(`bank: search: ${err.message}`); return 2; }
  return 0;
}
