import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, mkput, spawnBank } from '../../testkit.mjs';
import { spawnProc } from '../../testkit/proc.mjs';
import { DatabaseSync } from 'node:sqlite';
import { search, searchFull, indexAll, formatPlain, ftsQuery, VI_ONLY, hasTerms, rrf, chunkNote } from './search.mjs';
import { cfg } from '../../infra/config.mjs';
const MIN_COS = cfg('search.min_cosine_similarity');

const put = mkput(0);
const note = (/** @type {string} */ summary, source = 'src/a.ts', body = 'body') => `---\nsource: ${source}\ncreated: 2026-01-01\nsummary: ${summary}\n---\n${body}\n`;
const mk = () => {
  const b = tmp();
  put(b, 'knowledge/global/pool.md', note('Database pool exhaustion', 'src/pool.ts', 'raise max connections'));
  put(b, 'knowledge/p/jet.md', note('Jet BigQuery export', 'jet-bq/export.py', 'tìm kiếm ngữ nghĩa với embeddings'));
  put(b, 'knowledge/p/retry.md', note('Retry with backoff', 'src/retry.ts', 'exponential backoff jitter'));
  return b;
};
const stub = () => { const f = async (/** @type {string[]} */ ts) => { f.n += ts.length; return ts.map(t => [/pool/i.test(t) ? 1 : 0, /backoff/i.test(t) ? 1 : 0, 0.1]); }; f.n = 0; return f; };
const cli = (/** @type {string} */ b, /** @type {string[]} */ args, /** @type {Record<string, string>} */ env = {}) => spawnBank(['search', ...args], { env: { ...process.env, MEMORY_BANK: b, ...env } });

test('fts-only: ranks, summary returned, source: field searchable, diacritics folded', async () => {
  const b = mk();
  const r = await search(b, 'backoff', { mode: 'fts' });
  assert.equal(r[0].path, 'knowledge/p/retry.md'); assert.equal(r[0].summary, 'Retry with backoff');
  assert.equal((await search(b, 'pool.ts', { mode: 'fts' }))[0].path, 'knowledge/global/pool.md');
  assert.equal((await search(b, 'tim kiem ngu nghia', { mode: 'fts' }))[0].path, 'knowledge/p/jet.md');
  assert.equal((await search(b, 'tìm kiếm', { mode: 'fts' }))[0].path, 'knowledge/p/jet.md');
  assert.equal((await search(b, 'jet-bq', { mode: 'fts' }))[0].path, 'knowledge/p/jet.md');
  rmSync(b, { recursive: true });
});

test('sanitisation: hostile queries never throw', async () => {
  const b = mk();
  for (const q of ['', '   ', '"', 'a"b', 'jet-bq', 'AND', 'OR NOT', 'NEAR(a b)', '*', 'a*', 'col:x', '(a', 'a)', '"unclosed', "it's", '-', '^x', '{}', 'tìm kiếm'])
    await assert.doesNotReject(search(b, q, { mode: 'fts' }), q);
  assert.deepEqual(await search(b, '', { mode: 'fts' }), []);
  assert.equal(ftsQuery('jet-bq AND "x"'), '"jet" OR "bq" OR "AND" OR "x"');
  rmSync(b, { recursive: true });
});

test('rrf: sums reciprocal ranks', () => {
  assert.deepEqual(rrf([['a', 'b', 'c'], ['c', 'b']]).map(x => x.path), ['c', 'b', 'a']);
});

test('hybrid: semantic-only hit (zero token overlap) present in hybrid, absent in fts-only', async () => {
  const b = mk();
  const q = 'Pool';
  assert.ok((await search(b, q, { mode: 'fts' })).length);
  const embed = async (/** @type {string[]} */ ts) => ts.map(t => (t === 'xqzv' ? [1, 0, 0.1] : [/pool/i.test(t) ? 1 : 0, /backoff/i.test(t) ? 1 : 0, 0.1]));
  const h = await search(b, 'xqzv', { embed, k: 5 });
  assert.equal(h[0].path, 'knowledge/global/pool.md'); assert.equal(h[0].via, 'sem');
  assert.deepEqual(await search(b, 'xqzv', { mode: 'fts' }), []);
  rmSync(b, { recursive: true });
});

test('hybrid: fts and sem disagree -> RRF rank order asserted', async () => {
  const b = tmp();
  put(b, 'knowledge/p/a.md', note('alpha', 's', 'kiwi kiwi kiwi'));
  put(b, 'knowledge/p/b.md', note('beta', 's', 'kiwi plus other words here to dilute'));
  put(b, 'knowledge/p/c.md', note('gamma', 's', 'nothing relevant'));
  const vec = (/** @type {string} */ t) => (/kiwi kiwi/.test(t) ? [0, 1, 0] : /dilute/.test(t) ? [0.6, 0.8, 0] : /nothing relevant/.test(t) ? [1, 0, 0] : [1, 0, 0]);
  const embed = async (/** @type {string[]} */ ts) => ts.map(vec);
  const fts = (await search(b, 'kiwi', { mode: 'fts' })).map(h => h.path);
  assert.deepEqual(fts, ['knowledge/p/a.md', 'knowledge/p/b.md']);
  const h = await search(b, 'kiwi', { embed, k: 5 });
  assert.deepEqual(h.map(x => x.path), ['knowledge/p/b.md', 'knowledge/p/a.md', 'knowledge/p/c.md']);
  assert.equal(h[0].via, 'fts+sem');
  assert.equal(h[2].via, 'sem');
  rmSync(b, { recursive: true });
});

test('fallback: embed throws -> fts results, warning, no throw', async () => {
  const b = mk();
  /** @type {string[]} */
  const w = [];
  const r = await search(b, 'backoff', { embed: async () => { throw new Error('down'); }, warn: m => w.push(m) });
  assert.equal(r[0].path, 'knowledge/p/retry.md'); assert.equal(w.length, 1); assert.match(w[0], /keyword only/);
  rmSync(b, { recursive: true });
});

test('cli: dead ollama -> exit 0, stderr warning, results on stdout; --json; --k; --fts-only', () => {
  const b = mk();
  const env = { OLLAMA_HOST: 'http://127.0.0.1:1' };
  const r = cli(b, ['backoff', 'jitter'], env);
  assert.equal(r.status, 0); assert.match(r.stderr, /keyword only/); assert.match(r.stdout, /^# mode: fts-only \(embeddings unavailable: /); assert.match(r.stdout, /\nknowledge\/p\/retry\.md\tfts\t/);
  assert.equal(JSON.parse(cli(b, ['pool', '--json', '--k', '1'], env).stdout).results.length, 1);
  assert.equal(cli(b, ['pool', '--fts-only']).stderr, '');
  assert.equal(cli(b, ['"', '(']).status, 2);
  rmSync(b, { recursive: true });
});

test('ftsQuery: mixed VI query ORs only ASCII words; pure VI query keeps words', () => {
  assert.equal(ftsQuery('tạm của'), VI_ONLY);
  assert.equal(ftsQuery('kho tạm của Git'), '"Git"');
  assert.equal(ftsQuery('kho tạm của cache'), '"cache"');
  assert.equal(ftsQuery('git status'), '"git" OR "status"');
});

test('ftsQuery: with accents, VI-shaped lowercase ASCII words are Vietnamese; others stay English', () => {
  for (const w of 'can tin ban to do so cat'.split(' ')) assert.equal(ftsQuery(`tạm ${w}`), VI_ONLY, w);
  for (const w of 'git map bin chat ui pin hit top sem'.split(' ')) assert.equal(ftsQuery(`tạm ${w}`), `"${w}"`, w);
  for (const w of 'cache token hook skill job dbt Git worktree FTS5'.split(' ')) assert.equal(ftsQuery(`tạm ${w}`), `"${w}"`, w);
});

test('ftsQuery: tech-word allowlist keeps English terms in accented queries', () => {
  assert.equal(ftsQuery('sửa map ui'), '"map" OR "ui"');
  assert.equal(ftsQuery('lỗi tag git'), '"tag" OR "git"');
  assert.equal(ftsQuery('kho tạm của git'), '"git"');
});

test('ftsQuery: pure ASCII English query unchanged, syllable rule not applied', () => {
  assert.equal(ftsQuery('git map cache'), '"git" OR "map" OR "cache"');
  assert.equal(ftsQuery('map'), '"map"');
});

test('run: pure-VI hybrid skips FTS list; embed down falls back to FTS', async () => {
  const b = tmp();
  put(b, 'knowledge/p/vi.md', note('Kho', 's', 'tạm của kho'));
  const embed = async (/** @type {string[]} */ ts) => ts.map(t => /tạm/.test(t) ? [1, 0] : [0.9, 0]);
  const h = await search(b, 'tạm của', { embed, k: 5 });
  assert.ok(h.length && h.every(x => x.via === 'sem'));
  const f = await search(b, 'tạm của', { embed: async () => { throw new Error('down'); }, warn: () => {}, k: 5 });
  assert.ok(f.some(x => x.via === 'fts'));
  rmSync(b, { recursive: true });
});

test('match provenance: output shape for fts, sem-only and both; tab in summary collapsed', async () => {
  const b = tmp();
  put(b, 'knowledge/p/both.md', note("Title\twith\ttab\nand newline", 's', 'both common kw'));
  put(b, 'knowledge/p/fts.md', note('Only FTS', 's', 'common other'));
  put(b, 'knowledge/p/sem.md', note('Only Sem', 's', 'distinct text'));
  const embed = async (/** @type {string[]} */ ts) => ts.map(t => /query/i.test(t) ? [1, 0] : /both/i.test(t) ? [0.9, 0] : /distinct/i.test(t) ? [0.8, 0] : [0, 0]);
  const res = await searchFull(b, 'query common', { embed, k: 5 });
  const both = res.hits.find(h => h.path.endsWith('both.md'));
  const fts = res.hits.find(h => h.path.endsWith('fts.md'));
  const sem = res.hits.find(h => h.path.endsWith('sem.md'));
  assert.ok(both); assert.ok(fts); assert.ok(sem);
  assert.equal(both.via, 'fts+sem');
  assert.ok(typeof both.cos === 'number');
  assert.ok(typeof both.bm25 === 'number');
  assert.equal(fts.via, 'fts');
  assert.ok(typeof fts.bm25 === 'number');
  assert.equal(sem.via, 'sem');
  assert.ok(typeof sem.cos === 'number');
  assert.ok(!both.summary.includes('\t'));
  assert.ok(!both.summary.includes('\n'));
  const plain = formatPlain(res);
  const lines = plain.split('\n');
  assert.match(lines[0], /^knowledge\/p\/[^\t]+\t(fts|sem|fts\+sem)\t(cos=\d\.\d{3}|bm25=\d+\.\d{2})\t/);
  assert.match(lines[1], /^\s\s>\s/);
  rmSync(b, { recursive: true });
});

test('MIN_COS: sem-only hit below floor dropped; fts hit with low cos kept', async () => {
  const b = tmp();
  put(b, 'knowledge/p/f.md', note('FTS hit', 's', 'target'));
  put(b, 'knowledge/p/s.md', note('Sem low', 's', 'low cosine candidate'));
  const embedLow = async (/** @type {string[]} */ ts) => ts.map(t => /query/i.test(t) ? [1, 0] : /target/i.test(t) ? [0.2, 0.9] : /candidate/i.test(t) ? [0.3, 0.9] : [0, 0]);
  const res = await searchFull(b, 'query target', { embed: embedLow, k: 5 });
  const f = res.hits.find(h => h.path.endsWith('f.md'));
  const s = res.hits.find(h => h.path.endsWith('s.md'));
  assert.ok(f, 'fts hit kept even with cos < MIN_COS');
  assert.ok(typeof f.cos === 'number' && f.cos < MIN_COS);
  assert.ok(!s, 'sem-only hit below MIN_COS must be dropped');
  rmSync(b, { recursive: true });
});

test('degraded mode on stdout: mode fts or partial index prints # mode: ...', async () => {
  const b = tmp();
  put(b, 'knowledge/p/a.md', note('A', 's', 'alpha'));
  const rFts = await searchFull(b, 'alpha', { embed: async () => { throw new Error('offline'); }, warn: () => {} });
  assert.match(formatPlain(rFts), /^# mode: fts-only \(embeddings unavailable:/);
  const rOk = await searchFull(b, 'alpha', { embed: async ts => ts.map(() => [1, 0, 0]) });
  assert.ok(!formatPlain(rOk).startsWith('# mode:'));
  rmSync(b, { recursive: true });
});

test('cli: unreachable ollama prints exact fts-only fallback line', () => {
  const b = tmp(); put(b, 'knowledge/p/a.md', note('A', 's', 'alpha'));
  const r = cli(b, ['alpha'], { OLLAMA_HOST: '127.0.0.1:1' });
  assert.match(r.stdout.split('\n')[0], /^# mode: fts-only \(embeddings unavailable: .+\)$/);
  rmSync(b, { recursive: true });
});

test('non-loopback OLLAMA_HOST: no request sent, fts-only status', async () => {
  const b = tmp(); put(b, 'knowledge/p/a.md', note('A', 's', 'alpha'));
  const old = process.env.OLLAMA_HOST, of = globalThis.fetch; let called = 0;
  globalThis.fetch = async () => { called++; throw new Error('should not fetch'); };
  try {
    for (const h of ['http://example.com:11434', '10.0.0.5:11434']) {
      process.env.OLLAMA_HOST = h;
      const r = await searchFull(b, 'alpha', { warn: () => {} });
      assert.equal(formatPlain(r).split('\n')[0], '# mode: fts-only (OLLAMA_HOST not loopback)');
      assert.equal(r.hits[0].path, 'knowledge/p/a.md');
    }
    assert.equal(called, 0);
  } finally { globalThis.fetch = of; if (old === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = old; rmSync(b, { recursive: true }); }
});

test('--sem-only with embed down falls back: exit 0, falls back to fts with warning', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha', 's', 'target'));
  const res = await searchFull(b, 'target', { mode: 'sem', embed: async () => { throw new Error('ollama down'); }, warn: m => w.push(m) });
  assert.equal(res.mode, 'fts');
  assert.equal(res.hits[0].path, 'knowledge/p/a.md');
  assert.ok(w.some(m => /embeddings unavailable/i.test(m)));
  rmSync(b, { recursive: true });
});

test('embed response validation: reject non-array / wrong-length / null / NaN vectors', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha', 's', 'alpha test'));
  const nullEmbed = /** @type {import('./search.mjs').EmbedFn} */ (async () => [[null, 1, 2]]);
  const r1 = await searchFull(b, 'alpha', { embed: nullEmbed, warn: m => w.push(m) });
  assert.equal(r1.mode, 'fts');
  const nanEmbed = async () => [[NaN, 1, 2]];
  const r2 = await searchFull(b, 'alpha', { embed: nanEmbed, warn: m => w.push(m) });
  assert.equal(r2.mode, 'fts');
  assert.ok(w.some(m => /invalid vectors/i.test(m)));
  rmSync(b, { recursive: true });
});

test('plain columns: fts, sem, fts+sem strength shape; cos for fts hits when vectors exist; bm25 when fts-only mode', async () => {
  const b = tmp();
  put(b, 'knowledge/p/both.md', note('Both', 's', 'both common kw'));
  put(b, 'knowledge/p/fts.md', note('Only FTS', 's', 'common other'));
  put(b, 'knowledge/p/sem.md', note('Only Sem', 's', 'distinct text'));
  const embed = async (/** @type {string[]} */ ts) => ts.map(t => /query/i.test(t) ? [1, 0] : /both/i.test(t) ? [0.9, 0.1] : /distinct/i.test(t) ? [0.8, 0.2] : [0, 1]);
  const lines = formatPlain(await searchFull(b, 'query common', { embed, k: 5 })).split('\n');
  const row = (/** @type {string} */ n) => /** @type {string} */ (lines.find(l => l.startsWith(`knowledge/p/${n}.md`))).split('\t');
  assert.match(row('both')[1], /^fts\+sem$/); assert.match(row('both')[2], /^cos=0\.\d{3}$/);
  assert.equal(row('fts')[1], 'fts'); assert.match(row('fts')[2], /^bm25=\d+\.\d{2}$/);
  assert.equal(row('sem')[1], 'sem'); assert.match(row('sem')[2], /^cos=0\.\d{3}$/);
  assert.equal(row('both')[3], 'Both');
  assert.ok(lines.every((l, i) => !l.startsWith('knowledge/') || /^ {2}> /.test(lines[i + 1])));
  const f = formatPlain(await searchFull(b, 'common', { mode: 'fts' })).split('\n');
  assert.match(f[0].split('\t')[2], /^bm25=\d+\.\d{2}$/);
  assert.equal(formatPlain({ status: '', hits: [] }), '# no matches');
  rmSync(b, { recursive: true });
});

test('cli: no matches prints "# no matches"; operator-only query prints usage on stderr, exit 2', () => {
  const b = mk();
  const r = cli(b, ['zzzznomatch', '--fts-only']);
  assert.equal(r.status, 0); assert.equal(r.stdout.trim(), '# no matches');
  const u = cli(b, ['AND', 'OR', 'NOT']);
  assert.equal(u.status, 2); assert.match(u.stderr, /usage/); assert.equal(u.stdout, '');
  assert.ok(!hasTerms('AND OR NOT')); assert.ok(hasTerms('AND git'));
  rmSync(b, { recursive: true });
});

test('--k: non-integer or < 1 uses 5 with a stderr warning', () => {
  const b = tmp();
  for (let i = 0; i < 8; i++) put(b, `knowledge/p/n${i}.md`, note(`N${i}`, 's', 'common'));
  for (const v of ['abc', '0', '-2', '2.5']) {
    const r = cli(b, ['common', '--fts-only', '--json', '--k', v]);
    assert.equal(JSON.parse(r.stdout).results.length, 5, v); assert.match(r.stderr, /--k needs an integer/, v);
  }
  const ok = cli(b, ['common', '--fts-only', '--json', '--k', '2']); assert.equal(JSON.parse(ok.stdout).results.length, 2); assert.equal(ok.stderr, '');
  rmSync(b, { recursive: true });
});

test('snippets come from the body: summary-only match does not echo frontmatter; sem chunk line too', async () => {
  const b = tmp();
  put(b, 'knowledge/p/a.md', note('zebraword summary', 'src/a.ts', 'unrelated body text'));
  const r = await searchFull(b, 'zebraword', { mode: 'fts' });
  assert.ok(!/source:|created:|summary:|---/.test(r.hits[0].snippet), r.hits[0].snippet);
  assert.equal(r.hits[0].snippet, 'unrelated body text');
  const s = await searchFull(b, 'qqq', { embed: async ts => ts.map(() => [1, 0]), mode: 'sem' });
  assert.equal(s.hits[0].snippet, 'unrelated body text');
  rmSync(b, { recursive: true });
});

test('wrong-dimension embeddings are an embed error: warn and fall back', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha', 's', 'alpha one'));
  put(b, 'knowledge/p/b.md', note('Beta', 's', 'alpha two'));
  const r = await searchFull(b, 'alpha', { embed: async ts => ts.map((_t, i) => i === 0 ? [1, 0, 0] : [1, 0]), warn: m => w.push(m) });
  assert.equal(r.mode, 'fts'); assert.ok(w.some(m => /dimension mismatch/.test(m)), w.join('|'));
  const b2 = tmp();
  /** @type {string[]} */
  const w2 = [];
  put(b2, 'knowledge/p/a.md', note('Alpha', 's', 'alpha one'));
  await searchFull(b2, 'alpha', { embed: async ts => ts.map(() => [1, 0, 0]) });
  const r2 = await searchFull(b2, 'alpha', { embed: async ts => ts.map(() => [1, 0]), warn: m => w2.push(m) });
  assert.equal(r2.mode, 'fts'); assert.ok(w2.some(m => /dimension mismatch/.test(m)));
  rmSync(b, { recursive: true }); rmSync(b2, { recursive: true });
});

test('whitespace-only note is not "not embedded": no partial-index status', async () => {
  const b = tmp();
  put(b, 'knowledge/p/a.md', note('A', 's', 'alpha'));
  put(b, 'knowledge/p/blank.md', '   \n\n  \n');
  const embed = async (/** @type {string[]} */ ts) => ts.map(() => [1, 0, 0]);
  const r1 = await searchFull(b, 'alpha', { embed }), r2 = await searchFull(b, 'alpha', { embed });
  assert.equal(r1.status, ''); assert.equal(r2.status, '');
  rmSync(b, { recursive: true });
});

/** @template T @param {string} name @param {string | undefined} value @param {() => Promise<T>} fn */
const withEnv = async (name, value, fn) => {
  const old = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; }
};

test('search: BANK_SQLITE_BUSY_MS reaches PRAGMA busy_timeout', async () => {
  const b = mk();
  /** @type {string[]} */
  const sqls = [];
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) { sqls.push(sql); return exec.call(this, sql); };
  try {
    await withEnv('BANK_SQLITE_BUSY_MS', '1234', () => search(b, 'alpha', { mode: 'fts' }));
    assert.ok(sqls.includes('PRAGMA busy_timeout=1234'), sqls.join('|'));
    sqls.length = 0;
    await withEnv('BANK_SQLITE_BUSY_MS', undefined, () => search(b, 'alpha', { mode: 'fts' }));
    assert.ok(sqls.includes('PRAGMA busy_timeout=5000'), sqls.join('|'));
  } finally { DatabaseSync.prototype.exec = exec; rmSync(b, { recursive: true }); }
});

test('searchFull: BANK_EMBED_MODEL and OLLAMA_HOST reach the default embed request', async () => {
  const b = tmp();
  /** @type {{ url: string | URL | Request, model: string }[]} */
  const seen = [];
  const of = globalThis.fetch;
  put(b, 'knowledge/p/a.md', note('A', 's', 'alpha'));
  globalThis.fetch = async (url, o) => { seen.push({ url, model: JSON.parse(/** @type {string} */ (o?.body)).model }); throw new Error('stub'); };
  try {
    await withEnv('OLLAMA_HOST', 'http://127.0.0.1:2', () => withEnv('BANK_EMBED_MODEL', 'probe-model', () => searchFull(b, 'alpha', { warn: () => {} })));
    assert.ok(seen.length > 0);
    for (const s of seen) { assert.ok(String(s.url).startsWith('http://127.0.0.1:2/api/embed'), String(s.url)); assert.equal(s.model, 'probe-model'); }
    seen.length = 0;
    await withEnv('OLLAMA_HOST', undefined, () => withEnv('BANK_EMBED_MODEL', undefined, () => searchFull(b, 'alpha', { warn: () => {} })));
    assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/embed');
    assert.equal(seen[0].model, 'bge-m3');
  } finally { globalThis.fetch = of; rmSync(b, { recursive: true }); }
});

test('searchFull: BANK_EMBED_BUDGET_MS sets the embed time left', async () => {
  const b = mk();
  /** @type {number[]} */
  const seen = [];
  const embed = async (/** @type {string[]} */ ts, /** @type {{ timeoutMs?: number } | undefined} */ o) => { seen.push(/** @type {number} */ (o?.timeoutMs)); return ts.map(() => [1, 0, 0]); };
  try {
    await withEnv('BANK_EMBED_BUDGET_MS', '777', () => searchFull(b, 'alpha', { embed }));
    assert.ok(seen[0] <= 777 && seen[0] > 600, String(seen[0]));
    const b2 = mk(); seen.length = 0;
    await withEnv('BANK_EMBED_BUDGET_MS', undefined, () => searchFull(b2, 'alpha', { embed }));
    assert.ok(seen[0] <= 5000 && seen[0] > 4000, String(seen[0]));
    rmSync(b2, { recursive: true });
  } finally { rmSync(b, { recursive: true }); }
});

test('indexAll: BANK_EMBED_INDEX_TIMEOUT_MS is the embed timeout', async () => {
  const b = mk();
  /** @type {number[]} */
  const seen = [];
  const embed = async (/** @type {string[]} */ ts, /** @type {{ timeoutMs?: number } | undefined} */ o) => { seen.push(/** @type {number} */ (o?.timeoutMs)); return ts.map(() => [1, 0, 0]); };
  try {
    await withEnv('BANK_EMBED_INDEX_TIMEOUT_MS', '4321', () => indexAll(b, { embed }));
    assert.ok(seen.length > 0); assert.ok(seen.every(t => t === 4321), seen.join(','));
    const b2 = mk(); seen.length = 0;
    await withEnv('BANK_EMBED_INDEX_TIMEOUT_MS', undefined, () => indexAll(b2, { embed }));
    assert.ok(seen.length > 0); assert.ok(seen.every(t => /** @type {number} */ (t) === 120000), seen.join(','));
    rmSync(b2, { recursive: true });
  } finally { rmSync(b, { recursive: true }); }
});

test('cli: no usable terms (empty, punctuation, operators only) prints usage on stderr and exits 2', () => {
  const b = mk();
  for (const args of [[], ['...'], ['AND', 'OR', 'NOT']]) {
    const r = cli(b, args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.equal(r.stdout, '', JSON.stringify(args));
    assert.match(r.stderr, /^usage: bank search /, JSON.stringify(args));
    assert.match(r.stderr, /bank search --help/, JSON.stringify(args));
  }
  rmSync(b, { recursive: true });
});

test('cli: unknown -- flags exit 2 with an error naming the command help', () => {
  const b = mk();
  for (const args of [['topic', '--bogus'], ['--bogus'], ['topic', '--k', '3', '--bogus']]) {
    const r = cli(b, args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.equal(r.stdout, '', JSON.stringify(args));
    assert.match(r.stderr, /^bank: search: unknown flag --bogus; run "bank search --help"\n$/, JSON.stringify(args));
  }
  rmSync(b, { recursive: true });
});

test('incremental: unchanged not re-embedded, changed re-indexed, deleted removed', async () => {
  const b = mk(), e = stub();
  await search(b, 'pool', { embed: e });
  assert.equal(e.n, 3 + 1);
  e.n = 0; await search(b, 'pool', { embed: e });
  assert.equal(e.n, 1);
  put(b, 'knowledge/p/retry.md', note('Retry with zebra', 'src/retry.ts', 'changed'));
  e.n = 0; await search(b, 'zebra', { embed: e });
  assert.equal(e.n, 2);
  assert.equal((await search(b, 'zebra', { mode: 'fts' }))[0].summary, 'Retry with zebra');
  rmSync(join(b, 'knowledge/p/retry.md'));
  assert.deepEqual(await search(b, 'zebra', { mode: 'fts' }), []);
  assert.ok(!(await search(b, 'pool', { embed: e, k: 10 })).some(h => h.path.endsWith('retry.md')));
  assert.equal(readFileSync(join(b, '.cache/.gitignore'), 'utf8'), '*\n');
  rmSync(b, { recursive: true });
});

test('bank docs are not indexed: Markdown under bank docs/ is not searchable', async () => {
  const b = mk();
  put(b, 'docs/p/x.md', '# Distinctive manual\n\nquokka reference\n');
  put(b, 'docs/p/no-heading.md', 'quokka fallback\n');
  assert.deepEqual(await search(b, 'quokka', { mode: 'fts' }), []);
  const hybrid = await search(b, 'quokka', { embed: async ts => ts.map(() => [1, 0, 0]), k: 10 });
  assert.ok(hybrid.every(h => !h.path.startsWith('docs/')));
  assert.equal((await search(b, 'backoff', { mode: 'fts' }))[0].path, 'knowledge/p/retry.md');
  rmSync(b, { recursive: true });
});

test('legacy bank docs rows are dropped from notes, fts and vecs on the next search', async () => {
  const b = mk();
  const docsPath = 'docs/p/x.md';
  put(b, docsPath, '# Distinctive manual\n\nquokka reference\n');
  mkdirSync(join(b, '.cache'), { recursive: true });
  const db = new DatabaseSync(join(b, '.cache', 'bank.db'));
  db.exec(`CREATE TABLE notes(path TEXT PRIMARY KEY, hash TEXT, summary TEXT);
    CREATE VIRTUAL TABLE fts USING fts5(path UNINDEXED, summary, body, tokenize="porter unicode61 remove_diacritics 2");
    CREATE TABLE vecs(path TEXT, chunk INTEGER, model TEXT, dim INTEGER, vec BLOB, head TEXT, PRIMARY KEY(path, chunk))`);
  db.prepare('INSERT INTO notes(path, hash, summary) VALUES(?,?,?)').run(docsPath, 'legacy-hash', 'Distinctive manual');
  db.prepare('INSERT INTO fts(path, summary, body) VALUES(?,?,?)').run(docsPath, 'Distinctive manual', '# Distinctive manual\n\nquokka reference');
  db.prepare('INSERT INTO vecs(path, chunk, model, dim, vec, head) VALUES(?,?,?,?,?,?)').run(docsPath, 0, 'bge-m3', 3, new Uint8Array(Float32Array.from([1, 0, 0]).buffer), 'quokka');
  db.close();
  assert.deepEqual((await search(b, 'quokka', { mode: 'fts' })).map(h => h.path), []);
  const check = new DatabaseSync(join(b, '.cache', 'bank.db'));
  try {
    for (const t of ['notes', 'fts', 'vecs']) {
      assert.equal(/** @type {{ n: number }} */ (check.prepare(`SELECT count(*) n FROM ${t} WHERE path=?`).get(docsPath)).n, 0, t);
    }
  } finally { check.close(); }
  rmSync(b, { recursive: true });
});

test('model change re-embeds all', async () => {
  const b = mk(), e = stub();
  await search(b, 'pool', { embed: e, model: 'm1' });
  e.n = 0; await search(b, 'pool', { embed: e, model: 'm1' });
  assert.equal(e.n, 1);
  e.n = 0; await search(b, 'pool', { embed: e, model: 'm2' });
  assert.equal(e.n, 4);
  rmSync(b, { recursive: true });
});

test('invalid_at notes are not searchable, also when invalidated after indexing', async () => {
  const b = tmp(), e = stub();
  put(b, 'knowledge/p/a.md', note('A', 's', 'zebra stripes'));
  put(b, 'knowledge/p/b.md', `---\nsource: s\ninvalid_at: 2026-02-01\nsummary: B\n---\nzebra herd\n`);
  let r = await searchFull(b, 'zebra', { embed: e, warn: () => {} });
  assert.deepEqual(r.hits.map(h => h.path), ['knowledge/p/a.md']);
  put(b, 'knowledge/p/a.md', `---\nsource: s\ninvalid_at: 2026-03-01\nsummary: A\n---\nzebra stripes\n`);
  r = await searchFull(b, 'zebra', { embed: e, warn: () => {} });
  assert.equal(r.hits.length, 0);
  rmSync(b, { recursive: true });
});

test('bank search --index: full index with no embed budget, one-line summary, exit 0', async () => {
  const b = tmp(), e = stub();
  put(b, 'knowledge/p/a.md', note('A', 's', 'content a'));
  put(b, 'knowledge/p/b.md', note('B', 's', 'content b'));
  const r = await indexAll(b, { embed: e });
  assert.equal(r.notes, 2);
  assert.ok(r.chunks >= 2);
  const w = [];
  put(b, 'knowledge/p/c.md', note('C', 's', 'content c'));
  const r2 = await indexAll(b, { embed: async () => { throw new Error('down'); }, warn: m => w.push(m) });
  assert.equal(r2.notes, 3);
  assert.ok(w.length > 0);
  rmSync(b, { recursive: true });
});

test('symlinks: loop symlink bank yields each note once', async () => {
  const b = tmp();
  put(b, 'knowledge/p/real.md', note('Real note', 's', 'content'));
  symlinkSync(join(b, 'knowledge'), join(b, 'knowledge/loop'), 'dir');
  const res = await search(b, 'real', { mode: 'fts' });
  assert.equal(res.length, 1);
  assert.equal(res[0].path, 'knowledge/p/real.md');
  const r = cli(b, ['real', '--fts-only']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim().split('\n').filter(l => l.startsWith('knowledge/')).length, 1);
  rmSync(b, { recursive: true });
});

test('read-only cache: chmod 500 .cache falls back to :memory:, stderr warning, results printed, exit 0', async () => {
  if (process.getuid && process.getuid() === 0) return;
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('A note', 's', 'hello world'));
  const cache = join(b, '.cache');
  mkdirSync(cache, { recursive: true });
  chmodSync(cache, 0o500);
  try {
    const res = await searchFull(b, 'hello', { mode: 'fts', warn: m => w.push(m) });
    assert.equal(res.hits.length, 1);
    assert.equal(res.hits[0].path, 'knowledge/p/a.md');
    assert.ok(w.some(m => /cache not writable/i.test(m)));
  } finally {
    chmodSync(cache, 0o700);
    rmSync(b, { recursive: true });
  }
});

test('corrupt bank.db (garbage bytes) rebuilds with warning', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha', 's', 'content text'));
  mkdirSync(join(b, '.cache'), { recursive: true });
  writeFileSync(join(b, '.cache', 'bank.db'), 'NOT_SQLITE_GARBAGE_BYTES_12345');
  const res = await search(b, 'alpha', { warn: m => w.push(m), embed: async ts => ts.map(() => [1, 0]) });
  assert.equal(res.length, 1);
  assert.ok(w.some(m => /cache corrupt/i.test(m)));
  rmSync(b, { recursive: true });
});

test('old-schema db rebuilds with warning', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha', 's', 'content text'));
  mkdirSync(join(b, '.cache'), { recursive: true });
  const db = new DatabaseSync(join(b, '.cache', 'bank.db'));
  db.exec('CREATE TABLE notes(path TEXT PRIMARY KEY, hash TEXT, summary TEXT); CREATE TABLE vecs(path TEXT, vec BLOB);');
  db.close();
  const res = await search(b, 'alpha', { warn: m => w.push(m), embed: async ts => ts.map(() => [1, 0]) });
  assert.equal(res.length, 1);
  assert.ok(w.some(m => /rebuilding/i.test(m)));
  rmSync(b, { recursive: true });
});

test('chunkNote: heading split, tiny-section merge, 2000-char windows', () => {
  const md = [
    '# H1',
    'Short intro '.repeat(30),
    '## H2',
    'Tiny',
    '## H3',
    'A'.repeat(2500),
  ].join('\n');
  const chunks = chunkNote(md);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks[0].includes('Tiny') || chunks[1].includes('Tiny'));
  assert.ok(chunks.some(c => c.length > 200 && c.length <= 2000));
});

test('chunkNote: one 2500-char section without headings gives windows of [2000, 500]', () => {
  assert.deepEqual(chunkNote('x'.repeat(2500)).map(c => c.length), [2000, 500]);
});

test('embed budget: embed that never resolves, budgetMs 50 -> returns fts results quickly, next call embeds', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('Alpha note', 's', 'alpha target'));
  /** @type {((v: number[][]) => void) | undefined} */ let resolveNever;
  const hangingEmbed = () => new Promise(res => { resolveNever = /** @type {(v: number[][]) => void} */ (res); });
  const t0 = Date.now();
  const res = await searchFull(b, 'alpha', { embed: hangingEmbed, budgetMs: 50, warn: m => w.push(m) });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `budgetMs should abort quickly, took ${elapsed}ms`);
  assert.equal(res.mode, 'fts');
  assert.equal(res.hits[0].path, 'knowledge/p/a.md');
  const e = stub();
  const res2 = await searchFull(b, 'alpha', { embed: e });
  assert.equal(res2.mode, 'hybrid');
  if (resolveNever) resolveNever([]);
  rmSync(b, { recursive: true });
});

test('concurrency: parallel CLI processes (--index and --fts-only) on a fresh bank: all exit 0, no duplicate rows, integrity ok', async () => {
  const b = tmp();
  for (let i = 0; i < 50; i++) put(b, `knowledge/p/n${i}.md`, note(`Note ${i}`, 's', `keyword term ${i % 10}`));
  const env = { ...process.env, MEMORY_BANK: b, OLLAMA_HOST: 'http://127.0.0.1:1' };
  const go = (/** @type {string[]} */ args) => spawnProc(process.execPath, [new URL('../../bank.mjs', import.meta.url).pathname, 'search', ...args], { env }).done;
  const rs = await Promise.all(['--index', '--fts-only', '--index', '--fts-only', '--index', '--fts-only', '--fts-only'].map(a => go(a === '--index' ? [a] : ['keyword', a])));
  for (const r of rs) assert.equal(r.code, 0, r.err);
  const db = new DatabaseSync(join(b, '.cache', 'bank.db'));
  assert.equal(/** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM notes').get()).n, 50);
  assert.equal(/** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM (SELECT path FROM notes GROUP BY path HAVING count(*)>1)').get()).n, 0);
  assert.equal(/** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM (SELECT path, chunk FROM vecs GROUP BY path, chunk HAVING count(*)>1)').get()).n, 0);
  assert.equal(/** @type {{ n: number }} */ (db.prepare('SELECT count(*) n FROM (SELECT path FROM fts GROUP BY path HAVING count(*)>1)').get()).n, 0);
  assert.equal(/** @type {{ integrity_check: string }} */ (db.prepare('PRAGMA integrity_check').get()).integrity_check, 'ok');
  db.close(); rmSync(b, { recursive: true });
});

test('mid-sync embed failure then retry: stops on error, retried next call', async () => {
  const b = tmp();
  /** @type {string[]} */
  const w = [];
  put(b, 'knowledge/p/a.md', note('A', 's', 'first'));
  put(b, 'knowledge/p/b.md', note('B', 's', 'second'));
  let calls = 0;
  const failingEmbed = async (/** @type {string[]} */ ts) => {
    calls++;
    if (calls === 1) return ts.map(() => [1, 0]);
    throw new Error('mid-sync failure');
  };
  const partial = await searchFull(b, 'first', { embed: failingEmbed, warn: m => w.push(m) });
  assert.ok(w.some(m => /embedding stopped/i.test(m)));
  assert.match(formatPlain(partial).split('\n')[0], /^# mode: hybrid \(partial index: [12] notes not embedded\)$/);
  const e = stub();
  const retried = await searchFull(b, 'first', { embed: e });
  assert.ok(e.n > 0);
  assert.doesNotMatch(formatPlain(retried), /^# mode:/);
  rmSync(b, { recursive: true });
});

test('per-fact invalid_at strips only the invalidated fact from search while keeping live facts searchable', async () => {
  const b = tmp(), e = stub();
  put(b, 'knowledge/p/subj.md', '---\ncreated: 2026-11-22\nsummary: Subject\n---\n- Live zebra fact (source: src/a.ts)\n- Old giraffe fact (source: src/b.ts; invalid_at: 2026-11-22)\n');
  assert.equal((await search(b, 'zebra', { embed: e, warn: () => {} })).length, 1);
  assert.equal((await search(b, 'giraffe', { mode: 'fts', warn: () => {} })).length, 0);
  rmSync(b, { recursive: true });
});

test('cache: existing .cache/.gitignore is preserved by search', async () => {
  const b = tmp();
  put(b, 'knowledge/p/a.md', note('Alpha note', 's', 'alpha body'));
  mkdirSync(join(b, '.cache'), { recursive: true });
  writeFileSync(join(b, '.cache', '.gitignore'), 'keep-me\n');
  const res = await search(b, 'alpha', { mode: 'fts' });
  assert.equal(res.length, 1);
  assert.equal(res[0].path, 'knowledge/p/a.md');
  assert.equal(readFileSync(join(b, '.cache', '.gitignore'), 'utf8'), 'keep-me\n');
  rmSync(b, { recursive: true });
});

test('all-invalid fact lines exclude the note from FTS and semantic search, also after transitioning from live', async () => {
  const b = tmp(), e = stub();
  put(b, 'knowledge/p/dead.md', '---\ncreated: 2026-11-22\nsummary: Zebra facts\n---\n## Facts\n- Zebra is striped (source: src/a.ts; invalid_at: 2026-11-22)\n');
  put(b, 'knowledge/p/live.md', '---\ncreated: 2026-11-22\nsummary: Pool limits\n---\n- Pool max connections (source: src/pool.ts)\n');
  assert.equal((await search(b, 'zebra', { embed: e, warn: () => {} })).length, 0);
  assert.equal((await search(b, 'zebra', { mode: 'fts', warn: () => {} })).length, 0);
  assert.equal((await search(b, 'pool', { embed: e, warn: () => {} })).length, 1);
  put(b, 'knowledge/p/live.md', '---\ncreated: 2026-11-22\nsummary: Pool limits\n---\n- Pool max connections (source: src/pool.ts; invalid_at: 2026-11-22)\n');
  assert.equal((await search(b, 'pool', { embed: e, warn: () => {} })).length, 0);
  assert.equal((await search(b, 'pool', { mode: 'fts', warn: () => {} })).length, 0);
  rmSync(b, { recursive: true });
});
