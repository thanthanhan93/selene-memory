import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, renameSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { cfg } from '../infra/config.mjs';
import { load2 } from '../infra/fs.mjs';
import { withLock } from '../infra/lock.mjs';
import { redact } from '../infra/secrets.mjs';
import { repoRoot } from '../infra/git.mjs';
import { readJson } from '../infra/util.mjs';
import { initCacheDir, cacheRoot } from './cache.mjs';

export const groupsRoot = (bank = BANK) => join(bank, 'groups');
export const mePath = (bank = BANK) => join(bank, 'me.md');
export const groupDir = (name, bank = BANK) => join(groupsRoot(bank), name);
export const guidePath = (name, bank = BANK) => join(groupDir(name, bank), 'guide.md');
export const inboxPath = (name, bank = BANK) => join(groupDir(name, bank), 'inbox.jsonl');
export const casesPath = (name, bank = BANK) => join(groupDir(name, bank), 'cases.jsonl');
export const howtoDir = (name, bank = BANK) => join(groupDir(name, bank), 'howto');

const canon = p => {
  try { return realpathSync(p); }
  catch (e) {
    console.error(`bank: group memory: ${p}: ${/** @type {Error} */ (e).message}`);
    return resolve(p);
  }
};
const under = (p, dir) => p === dir || p.startsWith(dir + sep);

export function readGroups(bank = BANK) {
  const root = groupsRoot(bank);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = join(root, e.name, 'group.json');
    if (!existsSync(f)) continue;
    let g;
    try { g = readJson(f); }
    catch (err) { console.error(`bank: group memory: ${f}: ${/** @type {Error} */ (err).message}`); continue; }
    if (!g || typeof g !== 'object' || !Array.isArray(g.repos) || !Array.isArray(g.bots)) {
      console.error(`bank: group memory: ${f}: invalid group.json`);
      continue;
    }
    out.push({ name: e.name, repos: g.repos.filter(r => typeof r === 'string'), bots: g.bots.filter(b => typeof b === 'string') });
  }
  return out;
}

function matchedGroups(cwd, bank) {
  const cwdC = canon(cwd), main = repoRoot(cwd), mainC = main ? canon(main) : '';
  const groups = readGroups(bank);
  const byRepo = groups.filter(g => g.repos.some(r => {
    const rc = canon(r);
    return under(cwdC, rc) || (mainC !== '' && mainC === rc);
  }));
  if (byRepo.length) return byRepo;
  return groups.filter(g => g.bots.some(b => under(cwdC, canon(b))));
}

export function resolveGroup(cwd, bank = BANK) {
  const groups = matchedGroups(cwd, bank);
  if (groups.length === 1) return { kind: 'group', group: groups[0] };
  if (groups.length > 1) return { kind: 'multi', groups: groups.map(g => g.name).sort() };
  return { kind: 'none' };
}

const SECRET_PREFIX = '(?<![\\p{L}\\p{N}_])(?:api[_-]?key|secret|password|passwd|passcode|token|mật khẩu|mat khau|mật mã|mã khoá|mã khóa)(?![\\p{L}\\p{N}_])(?:\\s+của\\s+\\p{L}+(?:\\s+\\p{L}+)?)?';
const SECRET_VALUE_GUARD = '["\']?(?![$<{]|process\\.env)(?![^\\s"\'<>]*[()])';
const SECRET_KV_RE = new RegExp(
  `${SECRET_PREFIX}(?:\\s*[:=]\\s*|\\s+(?:là|is)\\s*[:=]\\s*)${SECRET_VALUE_GUARD}[^\\s"'<>]{4,}`,
  'giu',
);
const SECRET_WORD_RE = new RegExp(
  `${SECRET_PREFIX}\\s+(?:là|is)\\s+${SECRET_VALUE_GUARD}([^\\s"'<>]{4,})`,
  'giu',
);
const BARE_PASS_RE = new RegExp(
  '(?<![\\p{L}\\p{N}_])pass(?![\\p{L}\\p{N}_])(?:\\s*[:=]\\s*|\\s+(?:là|is)\\s*[:=]?\\s+|\\s+)'
  + '["\']?(?=[^\\s"\'<>]*[0-9.])(?![$<{]|process\\.env)(?![^\\s"\'<>]*[()])[^\\s"\'<>]{4,}',
  'giu',
);
const SECRET_QUOTED_RE = new RegExp(
  `(?:${SECRET_PREFIX}|(?<![\\p{L}\\p{N}_])pass(?![\\p{L}\\p{N}_]))(?:\\s*[:=]+\\s*|\\s+(?:là|is)\\s*[:=]*\\s*)`
  + '("(?:(?:\\\\.|[^"\\\\])*|[^"]*)"|\'(?:(?:\\\\.|[^\'\\\\])*|[^\']*)\')',
  'gisu',
);
const OPEN_PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?!.*-----END [A-Z ]*PRIVATE KEY-----)/s;
const redactQuoted = (m, quoted) => {
  if (!/\s/.test(quoted)) return m;
  const pem = quoted.search(OPEN_PEM_RE);
  // Keep an open PEM header so redact() still removes the key body after the closing quote.
  return pem < 0 ? '[redacted]' : `[redacted]${quoted.slice(pem)}`;
};
const TRAILING_PUNCT_RE = /[.,;:!?…)\]}>"']+$/u;
const SECRET_CHAR_RE = /[\d]|[^\p{L}\p{N}\s"'<>]/u;
const LOWER_RE = /\p{Ll}/u;
const UPPER_RE = /\p{Lu}/u;
const looksLikeSecretValue = v => {
  const core = String(v).replace(TRAILING_PUNCT_RE, '');
  if (!core) return false;
  return SECRET_CHAR_RE.test(core) || (LOWER_RE.test(core) && UPPER_RE.test(core));
};

export function redactText(t) {
  return redact(String(t).replace(SECRET_QUOTED_RE, redactQuoted))
    .replace(SECRET_KV_RE, '[redacted]')
    .replace(SECRET_WORD_RE, (m, val) => (looksLikeSecretValue(val) ? '[redacted]' : m))
    .replace(BARE_PASS_RE, '[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted]')
    .replace(/(?:\+84|0)(?:[\s.-]?\d){9}\b/g, '[redacted]')
    .replace(/\+\d{1,3}(?:[\s.-]?\d){7,12}\b/g, '[redacted]')
    .replace(/\b\d{12,}\b/g, '[redacted]');
}

const inboxLockDir = (name, bank) => join(cacheRoot(bank), 'group-inbox', name);
const withInboxLock = (name, bank, fn) => {
  initCacheDir(bank);
  return withLock(inboxLockDir(name, bank), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: `group inbox ${name}`,
  });
};

const writeLockDir = (name, bank) => join(cacheRoot(bank), 'group-write', name);
export const withGroupWriteLock = (name, bank, fn) => {
  initCacheDir(bank);
  return withLock(writeLockDir(name, bank), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: `group write ${name}`,
  });
};

/** @param {string} name @param {string} text @param {{ bank?: string, now?: number }} [opts] */
export function appendInbox(name, text, { bank = BANK, now = Date.now() } = {}) {
  const entry = { at: new Date(now).toISOString(), text: redactText(text) };
  withInboxLock(name, bank, () => {
    const f = inboxPath(name, bank);
    let sep = '';
    if (existsSync(f)) {
      const raw = readTextStrict(f, 'group inbox');
      for (const line of raw.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        let o;
        try { o = JSON.parse(s); }
        catch (e) { throw new Error(`bank: group inbox ${f}: ${/** @type {Error} */ (e).message}`); }
        if (!o || typeof o !== 'object' || typeof o.text !== 'string') throw new Error(`bank: group inbox ${f}: malformed line`);
      }
      sep = raw === '' || raw.endsWith('\n') ? '' : '\n';
    }
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, sep + JSON.stringify(entry) + '\n');
  });
  return entry;
}

export function readInbox(name, bank = BANK) {
  const f = inboxPath(name, bank);
  if (!existsSync(f)) return [];
  const out = [];
  for (const line of load2(f).split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object' && typeof o.text === 'string') out.push({ at: o.at, text: o.text });
      else console.error(`bank: group inbox ${f}: malformed line skipped`);
    } catch (e) { console.error(`bank: group inbox ${f}: ${/** @type {Error} */ (e).message}`); }
  }
  return out;
}

function readTextStrict(f, label) {
  try { return readFileSync(f, 'utf8'); }
  catch (e) { throw new Error(`bank: ${label} ${f}: ${/** @type {Error} */ (e).message}`); }
}

export function readCases(name, bank = BANK) {
  const f = casesPath(name, bank);
  if (!existsSync(f)) return [];
  const out = [];
  for (const line of readTextStrict(f, 'group cases').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let o;
    try { o = JSON.parse(s); }
    catch (e) { throw new Error(`bank: group cases ${f}: ${/** @type {Error} */ (e).message}`); }
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.text !== 'string' || typeof o.lesson !== 'string') {
      throw new Error(`bank: group cases ${f}: malformed line, needs string text and lesson`);
    }
    out.push(o);
  }
  return out;
}

/** @param {{ path: string, content: string }[]} writes */
function replaceFilesTogether(writes) {
  const files = writes.map(w => {
    const st = lstatSync(w.path, { throwIfNoEntry: false });
    return {
      ...w,
      tmp: `${w.path}.tmp-${process.pid}`,
      original: st ? { bytes: readFileSync(w.path), mode: st.mode & 0o7777 } : null,
    };
  });
  const replaced = [];
  try {
    for (const f of files) {
      writeFileSync(f.tmp, f.content, { mode: f.original?.mode });
      if (f.original) chmodSync(f.tmp, f.original.mode);
    }
    for (const f of files) {
      renameSync(f.tmp, f.path);
      replaced.push(f);
    }
  } catch (e) {
    const unrestored = [];
    for (const f of replaced) {
      try {
        if (f.original === null) rmSync(f.path);
        else {
          chmodSync(f.path, f.original.mode | 0o200);
          writeFileSync(f.path, f.original.bytes);
          chmodSync(f.path, f.original.mode);
        }
      } catch { unrestored.push(f.path); }
    }
    for (const f of files) try { rmSync(f.tmp, { force: true }); } catch {}
    if (unrestored.length) throw new Error(`${/** @type {Error} */ (e).message}; could not restore ${unrestored.join(', ')}`, { cause: e });
    throw e;
  }
}

const normText = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

function readDropTarget(path, rel) {
  try { return readFileSync(path, 'utf8'); }
  catch (e) { throw new Error(`bank: group ${rel}: ${/** @type {Error} */ (e).message}`); }
}

function regularFileExists(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${path}: not a regular file`);
  return st !== undefined;
}

/** @param {string} name @param {string} text @param {{ bank?: string, now?: number }} [opts] */
export function dropLesson(name, text, { bank = BANK, now = Date.now() } = {}) {
  const target = String(text).trim();
  if (!target) return { removed: 0, files: [] };
  return withGroupWriteLock(name, bank, () => {
    const files = [];
    const gp = guidePath(name, bank);
    if (regularFileExists(gp)) files.push({ path: gp, rel: 'guide.md' });
    const hd = howtoDir(name, bank);
    if (existsSync(hd)) for (const f of readdirSync(hd).filter(n => n.endsWith('.md')).sort()) {
      if (regularFileExists(join(hd, f))) files.push({ path: join(hd, f), rel: `howto/${f}` });
    }
    regularFileExists(casesPath(name, bank));
    const cases = readCases(name, bank);
    const loaded = files.map(f => ({ ...f, text: readDropTarget(f.path, f.rel) }));
    let removed = 0;
    const changed = [];
    const writes = [];
    for (const { path, rel, text: content } of loaded) {
      const lines = content.split('\n');
      const keep = [];
      let count = 0;
      for (const l of lines) {
        const t = l.trim();
        if (t === target || t === `- ${target}`) { count++; continue; }
        keep.push(l);
      }
      if (count > 0) {
        writes.push({ path, content: keep.join('\n') });
        removed += count;
        changed.push(rel);
      }
    }
    const key = normText(target);
    if (!cases.some(c => c.status === 'dropped' && normText(c.text) === key && normText(c.lesson) === key)) {
      const at = new Date(now).toISOString(), text = redactText(target);
      cases.push({ at, text, lesson: text, count: 1, status: 'dropped', droppedAt: at });
      mkdirSync(groupDir(name, bank), { recursive: true });
      writes.push({ path: casesPath(name, bank), content: cases.map(c => JSON.stringify(c) + '\n').join('') });
    }
    replaceFilesTogether(writes);
    return { removed, files: changed };
  });
}

const SUBAGENT_DROP_SECTIONS = new Set(['## Replies', '## Decisions']);
function stripSubagentSections(text) {
  const out = [];
  let dropping = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) dropping = SUBAGENT_DROP_SECTIONS.has(line.trimEnd());
    if (!dropping) out.push(line);
  }
  return out.join('\n').trim();
}
function keepSubagentSections(text) {
  const out = [];
  let keeping = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) keeping = SUBAGENT_DROP_SECTIONS.has(line.trimEnd());
    if (keeping) out.push(line);
  }
  return out.join('\n').trim();
}
export function meDroppedSectionsText(bank = BANK) {
  const p = mePath(bank);
  if (!existsSync(p)) return '';
  const text = keepSubagentSections(load2(p).trim());
  return text ? `# How I work (me.md — Replies & Decisions)\n\n${text}` : '';
}
const meBlock = (bank, mode) => {
  const p = mePath(bank);
  if (!existsSync(p)) return '';
  const raw = load2(p).trim();
  const text = mode === 'subagent' || mode === 'worker' ? stripSubagentSections(raw) : raw;
  return text ? `# How I work (me.md)\n\n${text}` : '';
};
const guideBlock = (name, bank) => {
  const p = guidePath(name, bank);
  if (!existsSync(p)) return '';
  const text = load2(p).trim();
  return text ? `# Group ${name} guide\n\n${text}` : '';
};
const inboxBlock = (name, bank) => {
  const entries = readInbox(name, bank);
  if (!entries.length) return '';
  return `## Said today\n` + entries.map(e => `- ${e.text}`).join('\n');
};
const multiBlock = groups => `# Groups\n\nYou look after several groups. Before you answer about one, run \`bank context group <name>\`:\n` + groups.map(g => `- ${g.name}: ${g.repos.map(r => basename(r)).join(', ')}`).join('\n');

/** @param {{ cwd?: string, mode?: string, bank?: string }} [opts] */
export function groupContextBlocks({ cwd, mode, bank = BANK } = {}) {
  const me = meBlock(bank, mode), groups = matchedGroups(cwd, bank);
  const blocks = [me];
  if (groups.length === 1) blocks.push(mode === 'main' ? inboxBlock(groups[0].name, bank) : guideBlock(groups[0].name, bank));
  else if (groups.length > 1) blocks.push(multiBlock(groups));
  return blocks.filter(Boolean);
}

export function guideText(cwd, bank = BANK) {
  const groups = matchedGroups(cwd, bank);
  return groups.length === 1 ? guideBlock(groups[0].name, bank) : '';
}

export function inboxText(cwd, bank = BANK) {
  const groups = matchedGroups(cwd, bank);
  return groups.length === 1 ? inboxBlock(groups[0].name, bank) : '';
}

export function groupListText(cwd, bank = BANK) {
  const groups = matchedGroups(cwd, bank);
  return groups.length > 1 ? multiBlock(groups) : '';
}

export function groupNotebook(name, bank = BANK) {
  if (!existsSync(groupDir(name, bank))) return '';
  return [guideBlock(name, bank), inboxBlock(name, bank)].filter(Boolean).join('\n\n');
}
