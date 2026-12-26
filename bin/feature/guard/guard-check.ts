// Guard check decision: match prefilter, then isolated check.ts, plus the fixtures runner.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECK_FILE, FIXTURE_NAME_RE, checkFile, legacyCheckFile } from '../../entity/guard.ts';
import { hasMatch, matchError, matchGuard } from '../../entity/guard-match.ts';
import { cfg } from '../../infra/config.ts';
import { redact } from '../../infra/secrets.ts';
import { one, readJson } from '../../infra/util.ts';
import { spawnDetached } from '../../infra/detach.ts';
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';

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

type GuardLike = { id?: string; scope?: string; dir: string; fm?: Record<string, unknown> | null };
type ChildResult = { spawnError?: true; timedOut?: true; code?: number | null; out?: string };

const clean = (s: unknown) => one(redact(String(s))).slice(0, 200);
const dlog = (where: string, detail: unknown) => { try { console.error(`bank guard: ${where}: ${detail}`); } catch {} };

function runChild(path: string, dir: string, event: unknown, timeoutMs: number, extraEnv: Record<string, string | undefined> = {}): Promise<ChildResult> {
  return new Promise(resolve => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess;
    const settle = (r: ChildResult) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    try {
      child = spawnDetached(process.execPath, ['--input-type=module', '-e', RUNNER, path], { cwd: dir, extraEnv, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
    } catch { return settle({ spawnError: true }); }
    const chunks: Buffer[] = [];
    child.on('error', () => settle({ spawnError: true }));
    child.stdin?.on('error', () => {});
    const resultPipe = child.stdio[3] as Readable | null | undefined;
    resultPipe?.on('data', (c: Buffer) => chunks.push(c));
    child.on('close', code => settle({ code, out: Buffer.concat(chunks).toString('utf8') }));
    timer = setTimeout(() => {
      const pid = child.pid;
      try {
        if (pid === undefined) child.kill('SIGKILL');
        else process.kill(-pid, 'SIGKILL');
      } catch { try { child.kill('SIGKILL'); } catch {} }
      settle({ timedOut: true });
    }, timeoutMs);
    child.stdin?.end(JSON.stringify(event));
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function normalise(v: unknown): { fire: boolean; detail?: string; error?: string } {
  if (v === true || v === false) return { fire: v };
  if (!isObj(v) || typeof v.fire !== 'boolean') return { fire: false, error: 'bad-return' };
  if (v.detail !== undefined && typeof v.detail !== 'string') return { fire: false, error: 'bad-return' };
  const r: { fire: boolean; detail?: string } = { fire: v.fire };
  if (v.detail !== undefined) r.detail = clean(v.detail);
  return r;
}

const parseLine = (out: string | undefined): Record<string, unknown> | null => {
  try { const o: unknown = JSON.parse(String(out).trim().split('\n').pop() ?? ''); return isObj(o) ? o : null; } catch { return null; }
};

export async function decide(guard: GuardLike, event: Record<string, unknown>, { timeoutMs = checkTimeoutMs(), env = {} }: { timeoutMs?: number; env?: Record<string, string | undefined> } = {}): Promise<{ fire: boolean; detail?: string; error?: string }> {
  try {
    const fm = guard?.fm;
    const bad = matchError(fm);
    if (bad) return { fire: false, error: bad };
    if (!matchGuard(fm, event)) return { fire: false };
    const path = checkFile(guard.dir);
    if (!path && legacyCheckFile(guard.dir)) return { fire: false, error: 'legacy-check' };
    if (!path && existsSync(guard.dir)) return hasMatch(fm) ? { fire: true } : { fire: false, error: 'no-fact-reading' };
    const r = await runChild(path ?? join(guard.dir, CHECK_FILE), guard.dir, event, timeoutMs, env);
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
    const err = e as Error;
    const error = clean('throw: ' + (err?.message ?? e));
    dlog(guard?.id || 'check', error);
    return { fire: false, error };
  }
}

export async function runFixtures(guard: GuardLike) {
  try {
    let names: string[] = [];
    try { names = readdirSync(join(guard.dir, 'fixtures')).filter(n => n.endsWith('.json')).sort(); } catch {}
    if (!names.length) return { pass: false, failed: ['no-fixtures'] };
    const stage = mkdtempSync(join(tmpdir(), 'bank-guard-fixture-'));
    try {
      const failed: string[] = [];
      let fires = 0, passes = 0;
      for (const n of names) {
        const name = n.slice(0, -'.json'.length);
        if (!FIXTURE_NAME_RE.test(name)) { failed.push(name); continue; }
        let f: unknown;
        try { f = readJson(join(guard.dir, 'fixtures', n)); } catch { failed.push(name); continue; }
        if (!isObj(f) || !isObj(f.event) || (f.expect !== 'fire' && f.expect !== 'pass')) { failed.push(name); continue; }
        const fixtureEnv: Record<string, string> = {};
        if (f.env !== undefined) {
          if (!isObj(f.env) || !Object.values(f.env).every(v => typeof v === 'string')) { failed.push(name); continue; }
          for (const [k, v] of Object.entries(f.env)) if (typeof v === 'string') fixtureEnv[k] = v;
        }
        if (f.expect === 'fire') fires++; else passes++;
        const env = { BANK_GUARD_STATE_DIR: stage, ...fixtureEnv };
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
