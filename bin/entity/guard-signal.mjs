// Guard signal entity: the one owner of guard signal records, their folder and their read. Used by: the guard dispatcher and `guard list`.
import { appendFileSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { today, DATE_RE } from '../infra/time.mjs';
import { cfg, DAY_MS } from '../infra/config.mjs';
import { dirs } from '../infra/fs.mjs';
import { CLIS } from './guard.mjs';
import { isProjectName } from './project.mjs';
import { cacheRoot, initCacheDir } from './cache.mjs';

export const GUARD_KINDS = ['run', 'fire', 'error', 'dispatcher'];
export const SIGNAL_KINDS = [...GUARD_KINDS, 'latency'];
export const SIGNAL_EFFECTS = ['block', 'inject'];
const PLATFORM_OF_CLI = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ claude: 'claude-code', opencode: 'opencode', agy: 'agy' }));
/** The audit platform of a signal, from the record's own `cli`; null for a record without a known `cli` (written before 2026-12-07, when writers began to pass it). @param {{ cli?: unknown }} rec */
export const signalPlatform = rec => (typeof rec.cli === 'string' && Object.hasOwn(PLATFORM_OF_CLI, rec.cli) ? PLATFORM_OF_CLI[rec.cli] : null);
export const DETAIL_MAX = 200;
/** @param {unknown} sid */
export const sidSafe = sid => String(sid ?? '').replace(/\W/g, '');
/** @param {string} stem */
export const signalStem = stem => ({ date: stem.slice(0, 10), sid: stem.slice(11) });
/** @param {string} bank @param {unknown} [project] */
export const signalDir = (bank, project) => join(cacheRoot(bank), 'guards', typeof project === 'string' && isProjectName(project) ? project : 'global');

/** @param {unknown} s */
const clip = s => { const c = String(s).slice(0, DETAIL_MAX); return /[\ud800-\udbff]$/.test(c) ? c.slice(0, -1) : c; };

/** @param {unknown} rec */
const shape = rec => {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const d = /** @type {Record<string, unknown>} */ (rec);
  if (typeof d.guard !== 'string' || !d.guard) return null;
  if (!SIGNAL_KINDS.includes(/** @type {string} */ (d.kind))) return null;
  if (d.cli !== undefined && !CLIS.includes(/** @type {string} */ (d.cli))) return null;
  if (d.ms !== undefined && !(typeof d.ms === 'number' && Number.isFinite(d.ms) && d.ms >= 0)) return null;
  /** @type {{ guard: string, version: string, kind: string, cli?: string, event?: string, effect?: string, agent_id?: string, detail?: string, ms?: number }} */
  const r = { guard: d.guard, version: String(d.version ?? ''), kind: /** @type {string} */ (d.kind) };
  if (d.cli !== undefined) r.cli = String(d.cli);
  if (typeof d.event === 'string' && d.event) r.event = d.event;
  if (d.effect !== undefined) r.effect = String(d.effect);
  if (d.agent_id !== undefined) r.agent_id = String(d.agent_id);
  if (d.detail !== undefined) r.detail = clip(d.detail);
  if (d.ms !== undefined) r.ms = Math.round(/** @type {number} */ (d.ms));
  return r;
};

/** @param {string} bank @param {Date} now */
function pruneSignals(bank, now) {
  const cutoff = today(new Date(now.getTime() - cfg('windows.signal_days') * DAY_MS));
  const root = join(cacheRoot(bank), 'guards');
  for (const p of dirs(root)) {
    let files = /** @type {string[]} */ ([]); try { files = readdirSync(join(root, p)); } catch {}
    for (const f of files) if (f.endsWith('.jsonl') && DATE_RE.test(f.slice(0, 10)) && f.slice(0, 10) < cutoff) { try { rmSync(join(root, p, f), { force: true }); } catch {} }
  }
}

/** @param {unknown} rec @param {{ bank?: string, project?: string, sid?: string, now?: Date }} [opts] */
export function appendSignal(rec, { bank = BANK, project, sid, now = new Date() } = {}) {
  const r = shape(rec);
  if (!r || !existsSync(bank)) return false;
  const dir = signalDir(bank, project);
  const file = join(dir, `${today(now)}-${sidSafe(sid).slice(0, 8) || 'nosid'}.jsonl`);
  try {
    initCacheDir(bank, { ignoreGitignoreError: true });
    mkdirSync(dir, { recursive: true });
    if (!existsSync(file)) pruneSignals(bank, now);
    appendFileSync(file, JSON.stringify({ ts: now.toISOString(), ...r }) + '\n');
    return true;
  } catch { return false; }
}

/** @typedef {{ ts: string, guard: string, version: string, kind: string, cli?: string, event?: string, effect?: string, agent_id?: string, detail?: string, ms?: number, project?: string, file?: string }} SignalRecord */
/** @type {Map<string, { mtimeMs: number, size: number, records: SignalRecord[], bad: number }>} */
const parsedCache = new Map();

/**
 * @param {string} filePath
 * @param {string[] | null} kindList
 * @param {Set<string> | null} kindSet
 * @returns {{ records: SignalRecord[], bad: number } | null}
 */
function parseSignalFile(filePath, kindList, kindSet) {
  let text; try { text = readFileSync(filePath, 'utf8'); } catch { return null; }
  const records = /** @type {SignalRecord[]} */ ([]);
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (kindList && !kindList.some(k => line.includes(k))) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (!kindSet || kindSet.has(obj.kind)) records.push(obj);
      } else bad++;
    } catch { bad++; }
  }
  return { records, bad };
}

/** @type {Map<string, { fingerprint: string, records: SignalRecord[] }>} */
const resultCache = new Map();

/** @param {string} [bank] @param {{ withProject?: boolean, withFile?: boolean, kinds?: string[], sinceDate?: string, warn?: (m: string) => void }} [opts] */
export function readSignals(bank = BANK, { withProject = false, withFile = false, kinds, sinceDate, warn = m => console.error(`bank: ${m}`) } = {}) {
  const kindList = Array.isArray(kinds) ? kinds : null;
  const kindSet = kindList ? new Set(kindList) : null;
  const kindKey = kindSet ? [...kindSet].sort().join(',') : '*';
  const todayDate = today();
  const nowMs = Date.now();
  const settleMs = cfg('serve.signal_settle_ms');
  /** @type {Array<{ records: SignalRecord[], project: string, stem: string }>} */
  const parts = [];
  const fingerprint = /** @type {string[]} */ ([]);
  let stable = true;
  /** @param {string} dir @param {string} project */
  const scan = (dir, project) => {
    let files; try { files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort(); } catch { return; }
    for (const f of files) {
      const date = f.slice(0, 10);
      const dated = DATE_RE.test(date);
      if (sinceDate && dated && date < sinceDate) continue;
      const filePath = join(dir, f);
      let parsed;
      let st;
      if (dated) {
        try { st = statSync(filePath); } catch { continue; }
        if (!st.isFile()) continue;
      }
      if (st && (date < todayDate || nowMs - st.mtimeMs > settleMs)) {
        const cacheKey = `${filePath}\0${kindKey}`;
        const cached = parsedCache.get(cacheKey);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          parsed = cached;
        } else {
          parsed = parseSignalFile(filePath, kindList, kindSet);
          if (!parsed) continue;
          parsedCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, records: parsed.records, bad: parsed.bad });
        }
        fingerprint.push(`${filePath}:${st.mtimeMs}:${st.size}`);
      } else {
        parsed = parseSignalFile(filePath, kindList, kindSet);
        if (!parsed) continue;
        stable = false;
      }
      parts.push({ records: parsed.records, project, stem: f.slice(0, -6) });
      if (parsed.bad) warn(`guard signals: ${filePath}: ${parsed.bad} malformed line(s) skipped`);
    }
  };
  for (const p of dirs(join(cacheRoot(bank), 'guards')).sort()) scan(join(cacheRoot(bank), 'guards', p), p);
  const resultKey = `${bank}\0${kindKey}\0${sinceDate ?? ''}`;
  const shared = stable && !withProject && !withFile;
  const joined = shared ? fingerprint.join('\n') : '';
  const hit = resultCache.get(resultKey);
  if (shared && hit && hit.fingerprint === joined) return hit.records.slice();
  const out = /** @type {SignalRecord[]} */ ([]);
  for (const { records, project, stem } of parts) {
    for (const obj of records) out.push(withProject || withFile ? { ...obj, ...(withProject && { project }), ...(withFile && { file: stem }) } : obj);
  }
  out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  if (shared) resultCache.set(resultKey, { fingerprint: joined, records: out });
  return shared ? out.slice() : out;
}
