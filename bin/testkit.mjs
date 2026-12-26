import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, utimesSync, rmSync, readdirSync, lstatSync, copyFileSync, chmodSync, readlinkSync, symlinkSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { after } from 'node:test';
import { today } from './infra/time.mjs';
import { TEST_ORCA_TIMEOUT_MS } from './testkit/env.mjs';

export const SCRIPT = new URL('./bank.mjs', import.meta.url).pathname;
export const GUARD_DEADLINE_MS = process.env.BANK_TEST_GUARD_DEADLINE_MS ?? '5000';
process.env.MEMORY_BANK = '/nonexistent/bank-test-memory-bank';
process.env.GIT_AUTHOR_NAME ??= 't';
process.env.GIT_AUTHOR_EMAIL ??= 't@t';
process.env.GIT_COMMITTER_NAME ??= 't';
process.env.GIT_COMMITTER_EMAIL ??= 't@t';
for (const k of Object.keys(process.env)) if (/^(BANK_|ORCA_|XDG_|CLAUDE_CONFIG_DIR$)/.test(k)) delete process.env[k];
process.env.BANK_ORCA_TIMEOUT_MS = TEST_ORCA_TIMEOUT_MS;

const made = [];
export const tmp = (prefix = 'bank-t-') => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); made.push(d); return d; };
after(() => { for (const d of made) try { rmSync(d, { recursive: true, force: true }); } catch {} });
process.env.HOME = tmp('test-home-');
export const mkput = defAge => (/** @type {string} */ root, /** @type {string} */ rel, /** @type {string} */ s, age = defAge) => { const f = join(root, rel); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); const t = Date.now() / 1000 - age; utimesSync(f, t, t); };
export const put = mkput(2 * 3600);
export const g = (/** @type {string} */ cwd, /** @type {string[]} */ ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { cwd, encoding: 'utf8' });
export const spawnBank = (/** @type {string[]} */ args, { env = process.env, cwd = process.cwd(), input = '' } = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { env, cwd, input, encoding: 'utf8' });
export const run = (/** @type {string} */ bank, /** @type {string} */ cwd, /** @type {string[]} */ ...a) => spawnBank(a, { env: { ...process.env, MEMORY_BANK: bank }, cwd });

export function copyTree(/** @type {string} */ src, /** @type {string} */ dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name), d = join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isSymbolicLink()) symlinkSync(readlinkSync(s), d);
    else {
      copyFileSync(s, d, constants.COPYFILE_FICLONE);
      const st = lstatSync(s);
      utimesSync(d, st.atime, st.mtime);
      chmodSync(d, st.mode & 0o7777);
    }
  }
  const st = lstatSync(src);
  utimesSync(dst, st.atime, st.mtime);
  chmodSync(dst, st.mode & 0o7777);
}

const repoTmpls = new Map();
/** @param {string} name @param {string} [branch] */
export const mkrepo = (name, branch = '') => {
  const key = branch ?? '';
  let tmpl = repoTmpls.get(key);
  if (!tmpl) {
    tmpl = tmp('repo-tmpl-');
    g(tmpl, 'init', '-q', ...(branch ? ['-b', branch] : []));
    g(tmpl, 'commit', '-q', '--allow-empty', '-m', 'i');
    repoTmpls.set(key, tmpl);
  }
  const r = join(tmp(), name);
  copyTree(tmpl, r);
  return r;
};
let bankTmpl = '';
export const mkbank = () => {
  if (!bankTmpl) {
    bankTmpl = tmp('bank-tmpl-');
    g(bankTmpl, 'init', '-q');
    g(bankTmpl, 'commit', '-q', '--allow-empty', '-m', 'i');
  }
  const b = tmp();
  copyTree(bankTmpl, b);
  return b;
};
export const note = (/** @type {string} */ s, /** @type {string} */ extra = '') => `---\nsource: src/a.ts\ncreated: 2026-01-01\nsummary: ${s}\n${extra}---\nbody\n`;
const guardMd = (/** @type {Record<string, unknown>} */ fm = {}, /** @type {string} */ body = 'msg') => '---\n' + Object.entries(fm).map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(', ')}]` : v}\n`).join('') + '---\n' + body + '\n';
/** @param {string} bank @param {string} scope @param {string} id @param {{ fm?: Record<string, unknown>, body?: string, check?: string, fixtures?: Record<string, unknown> }} [opts] */
export const putGuard = (bank, scope, id, { fm = {}, body = 'msg', check, fixtures = {} } = {}) => {
  const dir = join(bank, 'guards', scope, id);
  mkdirSync(dir, { recursive: true });
  const decl = { id, behaviour: 'b of ' + id, effect: 'block', event: 'before-tool', source: 'user order', created: today(), 'match-tool': 'Bash', ...fm };
  writeFileSync(join(dir, 'GUARD.md'), guardMd(decl, body));
  if (check !== undefined) writeFileSync(join(dir, 'check.mjs'), check);
  for (const [name, obj] of Object.entries(fixtures)) {
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(join(dir, 'fixtures', `${name}.json`), JSON.stringify(obj));
  }
  return dir;
};
/** @param {string} bank @param {string} project @param {object[]} recs @param {{ sid?: string, now?: Date }} [opts] */
export const putSignals = async (bank, project, recs, { sid = 'abcdef12', now = new Date() } = {}) => {
  const { appendSignal } = await import('./entity/guard-signal.mjs');
  for (const r of recs) appendSignal(r, { bank, project, sid, now });
};

/** Polls `check` until it returns a truthy value; the ceiling is generous so a loaded host never fails a wait, a pass returns at once. @returns {Promise<any>} the truthy value, or the last falsy value at the ceiling */
export async function waitUntil(check, { timeoutMs = 30000, pollMs = 10 } = {}) {
  const end = Date.now() + timeoutMs;
  let v = await check();
  while (!v && Date.now() < end) {
    await new Promise(r => setTimeout(r, pollMs));
    v = await check();
  }
  return v;
}
/** @param {string} root */
export function snapshotTree(root) {
  /** @type {Record<string, string>} */
  const out = {};
  /** @param {string} rel */
  const walk = rel => {
    const dir = rel ? join(root, rel) : root;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = join(root, r);
      if (e.isDirectory()) { out[r] = 'dir'; walk(r); }
      else if (e.isSymbolicLink()) out[r] = `link:${readlinkSync(p)}`;
      else out[r] = readFileSync(p, 'utf8');
    }
  };
  if (existsSync(root)) walk('');
  return out;
}
