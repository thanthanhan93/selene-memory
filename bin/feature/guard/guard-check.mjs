// Guard check decision: match prefilter, then isolated check.ts or check.mjs, plus the fixtures runner.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECK_FILES, FIXTURE_NAME_RE, checkFile } from '../../entity/guard.mjs';
import { hasMatch, matchError, matchGuard } from '../../entity/guard-match.mjs';
import { cfg } from '../../infra/config.mjs';
import { redact } from '../../infra/secrets.mjs';
import { one, readJson } from '../../infra/util.mjs';
import { spawnDetached } from '../../infra/detach.mjs';

export const checkTimeoutMs = () => cfg('timeouts.guard_check_ms');

const RUNNER = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const out = o => fs.writeSync(3, JSON.stringify(o) + '\\n');
const event = JSON.parse(fs.readFileSync(0, 'utf8'));
let mod;
try { mod = await import(pathToFileURL(process.argv[1]).href); }
catch (e) { out({ ok: false, kind: 'load', message: String(e?.message ?? e) }); process.exit(0); }
if (typeof mod.default !== 'function') { out({ ok: false, kind: 'no-export' }); process.exit(0); }
let value;
try { value = await mod.default(event, { state: { dir: process.env.BANK_GUARD_STATE_DIR || '' } }); }
catch (e) { out({ ok: false, kind: 'throw', message: String(e?.message ?? e) }); process.exit(0); }
out({ ok: true, value });
process.exit(0);
`;

/** @typedef {{ id?: string, scope?: string, dir: string, fm?: Record<string, unknown> | null }} GuardLike */
/** @typedef {{ spawnError?: true, timedOut?: true, code?: number | null, out?: string }} ChildResult */

/** @param {unknown} s */
const clean = s => one(redact(String(s))).slice(0, 200);
/** @param {string} where @param {unknown} detail */
const dlog = (where, detail) => { try { console.error(`bank guard: ${where}: ${detail}`); } catch {} };

/**
 * @param {string} path
 * @param {string} dir
 * @param {unknown} event
 * @param {number} timeoutMs
 * @param {Record<string, string | undefined>} [extraEnv]
 * @returns {Promise<ChildResult>}
 */
function runChild(path, dir, event, timeoutMs, extraEnv = {}) {
  return new Promise(resolve => {
    let done = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    /** @param {ChildResult} r */
    const settle = r => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    try {
      child = spawnDetached(process.execPath, ['--input-type=module', '-e', RUNNER, path], { cwd: dir, extraEnv, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
    } catch { return settle({ spawnError: true }); }
    /** @type {Buffer[]} */
    const chunks = [];
    child.on('error', () => settle({ spawnError: true }));
    /** @type {import('node:stream').Writable} */ (child.stdin).on('error', () => {});
    /** @type {import('node:stream').Readable} */ (child.stdio[3]).on('data', c => chunks.push(c));
    child.on('close', code => settle({ code, out: Buffer.concat(chunks).toString('utf8') }));
    timer = setTimeout(() => {
      try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      settle({ timedOut: true });
    }, timeoutMs);
    /** @type {import('node:stream').Writable} */ (child.stdin).end(JSON.stringify(event));
  });
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {unknown} v @returns {{ fire: boolean, detail?: string, error?: string }} */
function normalise(v) {
  if (v === true || v === false) return { fire: v };
  if (!isObj(v) || typeof v.fire !== 'boolean') return { fire: false, error: 'bad-return' };
  if (v.detail !== undefined && typeof v.detail !== 'string') return { fire: false, error: 'bad-return' };
  /** @type {{ fire: boolean, detail?: string }} */
  const r = { fire: v.fire };
  if (v.detail !== undefined) r.detail = clean(v.detail);
  return r;
}

/** @param {string | undefined} out */
const parseLine = out => {
  try { const o = JSON.parse(/** @type {string} */ (String(out).trim().split('\n').pop())); return isObj(o) ? o : null; } catch { return null; }
};

/** @param {GuardLike} guard @param {Record<string, unknown>} event @param {{ timeoutMs?: number, env?: Record<string, string | undefined> }} [opts] @returns {Promise<{ fire: boolean, detail?: string, error?: string }>} */
export async function decide(guard, event, { timeoutMs = checkTimeoutMs(), env = {} } = {}) {
  try {
    const fm = guard?.fm;
    const bad = matchError(fm);
    if (bad) return { fire: false, error: bad };
    if (!matchGuard(fm, event)) return { fire: false };
    const path = checkFile(guard.dir);
    if (!path && existsSync(guard.dir)) return hasMatch(fm) ? { fire: true } : { fire: false, error: 'no-fact-reading' };
    const r = await runChild(path ?? join(guard.dir, CHECK_FILES[0]), guard.dir, event, timeoutMs, env);
    if (r.spawnError) { dlog(guard?.id || 'check', 'spawn'); return { fire: false, error: 'spawn' }; }
    if (r.timedOut) return { fire: false, error: 'timeout' };
    const o = parseLine(r.out);
    if (o?.ok === false) {
      if (o.kind === 'load') return { fire: false, error: clean('load: ' + o.message) };
      if (o.kind === 'no-export') return { fire: false, error: 'no-export' };
      if (o.kind === 'throw') return { fire: false, error: clean('throw: ' + o.message) };
    }
    if (o?.ok === true) return normalise(o.value);
    return { fire: false, error: r.code ? `exit:${r.code}` : 'no-result' };
  } catch (e) {
    const err = /** @type {Error} */ (e);
    const error = clean('throw: ' + (err?.message ?? e));
    dlog(guard?.id || 'check', error);
    return { fire: false, error };
  }
}

/** @param {GuardLike} guard */
export async function runFixtures(guard) {
  try {
    /** @type {string[]} */
    let names = [];
    try { names = readdirSync(join(guard.dir, 'fixtures')).filter(n => n.endsWith('.json')).sort(); } catch {}
    if (!names.length) return { pass: false, failed: ['no-fixtures'] };
    const stage = mkdtempSync(join(tmpdir(), 'bank-guard-fixture-'));
    try {
      /** @type {string[]} */
      const failed = [];
      let fires = 0, passes = 0;
      for (const n of names) {
        const name = n.slice(0, -'.json'.length);
        if (!FIXTURE_NAME_RE.test(name)) { failed.push(name); continue; }
        /** @type {unknown} */
        let f;
        try { f = readJson(join(guard.dir, 'fixtures', n)); } catch { failed.push(name); continue; }
        if (!isObj(f) || !['fire', 'pass'].includes(/** @type {string} */ (f.expect)) || !isObj(f.event)) { failed.push(name); continue; }
        if (f.env !== undefined && (!isObj(f.env) || !Object.values(f.env).every(v => typeof v === 'string'))) { failed.push(name); continue; }
        if (f.expect === 'fire') fires++; else passes++;
        const env = { BANK_GUARD_STATE_DIR: stage, ...(isObj(f.env) ? /** @type {Record<string, string>} */ (f.env) : {}) };
        const r = await decide(guard, f.event, { env });
        if (r.error || r.fire !== (f.expect === 'fire')) failed.push(name);
      }
      if (!fires) failed.push('missing-fire');
      if (!passes) failed.push('missing-pass');
      return { pass: failed.length === 0, failed };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch {
    return { pass: false, failed: ['no-fixtures'] };
  }
}
