import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, renameSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { cfg } from '../infra/config.mjs';
import { load2 } from '../infra/fs.mjs';
import { withLock } from '../infra/lock.mjs';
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

/** @param {unknown} v @returns {v is string} */
const isString = v => typeof v === 'string';

/** @param {unknown} value @returns {{ repos: string[], bots: string[], autoApply: boolean } | null} */
function groupShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const g = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(g.repos) || !Array.isArray(g.bots)) return null;
  return { repos: g.repos.filter(isString), bots: g.bots.filter(isString), autoApply: g.autoApply === true };
}

/** @param {unknown} value @returns {boolean} */
export function isStrictGroupJson(value) {
  if (!groupShape(value)) return false;
  const g = /** @type {{ repos: unknown[], bots: unknown[] }} */ (value);
  return g.repos.every(isString) && g.bots.every(isString);
}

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
    const shape = groupShape(g);
    if (!shape) {
      console.error(`bank: group memory: ${f}: invalid group.json`);
      continue;
    }
    if (g.autoApply !== undefined && typeof g.autoApply !== 'boolean') {
      console.error(`bank: group memory: ${f}: invalid autoApply (expected boolean); treating as false`);
    }
    out.push({ name: e.name, repos: shape.repos, bots: shape.bots, autoApply: shape.autoApply });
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

/** @param {unknown} value */
function normalizeSourceLink(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = /** @type {Record<string, unknown>} */ (value);
  const sourceId = typeof v.sourceId === 'string' && v.sourceId.trim() ? v.sourceId.trim() : '';
  const session = typeof v.session === 'string' && v.session.trim() ? v.session.trim() : '';
  const sourceEventId = typeof v.sourceEventId === 'string' && v.sourceEventId.trim() ? v.sourceEventId.trim() : '';
  if (sourceId || (session && sourceEventId)) {
    return {
      ...(sourceId ? { sourceId } : {}),
      ...(session ? { session } : {}),
      ...(sourceEventId ? { sourceEventId } : {}),
    };
  }
  return null;
}

/** @param {string} name @param {string} text @param {{ bank?: string, now?: number, meta?: { sourceEventId?: string, session?: string, repo?: string, sourceLink?: { sourceId?: string, session?: string, sourceEventId?: string } } }} [opts] */
export function appendInbox(name, text, { bank = BANK, now = Date.now(), meta } = {}) {
  const entry = /** @type {Record<string, any>} */ ({ at: new Date(now).toISOString(), text });
  if (meta && typeof meta === 'object') {
    entry.source = 'inbox';
    entry.sourceEventId = typeof meta.sourceEventId === 'string' && meta.sourceEventId.trim()
      ? meta.sourceEventId.trim()
      : `inbox:${randomUUID()}`;
    entry.provenance = 'owner';
    if (typeof meta.session === 'string' && meta.session.trim()) entry.session = meta.session.trim();
    if (typeof meta.repo === 'string' && meta.repo.trim()) entry.repo = meta.repo.trim();
    const link = normalizeSourceLink(meta.sourceLink);
    if (link) entry.sourceLink = link;
  }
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

export function snapshotInboxRaw(name, bank = BANK) {
  const f = inboxPath(name, bank);
  if (!existsSync(f)) return [];
  return readTextStrict(f, 'group inbox').split('\n').filter(l => l !== '');
}

export function clearProcessedInbox(name, rawSnapshot, bank = BANK) {
  return withInboxLock(name, bank, () => {
    const f = inboxPath(name, bank);
    const counts = new Map();
    for (const l of rawSnapshot) counts.set(l, (counts.get(l) || 0) + 1);
    const current = snapshotInboxRaw(name, bank);
    const keep = [];
    for (const l of current) {
      const n = counts.get(l) || 0;
      if (n > 0) counts.set(l, n - 1);
      else keep.push(l);
    }
    const tmp = `${f}.tmp-${process.pid}`;
    writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '');
    renameSync(tmp, f);
    return keep.length;
  });
}

function writeCases(name, cases, bank) {
  const f = casesPath(name, bank);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  writeFileSync(tmp, cases.map(c => JSON.stringify(c)).join('\n') + (cases.length ? '\n' : ''));
  renameSync(tmp, f);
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
const droppedMatch = (c, text, lesson) => {
  const ct = normText(c.text), cl = normText(c.lesson), nt = normText(text), nl = normText(lesson);
  return (ct !== '' && (ct === nt || ct === nl)) || (cl !== '' && (cl === nt || cl === nl));
};

/** @param {string} name @param {{ text?: string, lesson?: string, at?: string, status?: string }} [spec] @param {string} [bank] */
export function recordCase(name, { text = '', lesson = '', at, status = 'active' } = {}, bank = BANK) {
  const cases = readCases(name, bank);
  const nt = normText(text);
  const nl = normText(lesson);
  const dropped = cases.find(c => c && c.status === 'dropped' && droppedMatch(c, text, lesson));
  if (dropped) return dropped;
  const active = cases.find(c => c && c.status !== 'dropped' && (
    nt !== ''
      ? normText(c.text) === nt
      : normText(c.text) === '' && nl !== '' && normText(c.lesson) === nl
  ));
  if (active) {
    active.count = (Number(active.count) || 1) + 1;
    active.at = at;
    active.lesson = lesson;
    writeCases(name, cases, bank);
    return active;
  }
  const entry = { at, text, lesson, count: 1, status };
  cases.push(entry);
  writeCases(name, cases, bank);
  return entry;
}

const normLine = s => normText(String(s).replace(/^-\s+/, ''));
/** @param {Array<Record<string, any>>} cases @param {string} line */
export function findDroppedCase(cases, line) {
  const n = normLine(line);
  if (!n) return null;
  for (const c of cases || []) {
    if (!c || c.status !== 'dropped') continue;
    for (const field of [c.lesson, c.text]) {
      const t = normText(field);
      if (!t) continue;
      if (n === t) return c;
      if (Math.min(n.length, t.length) >= 12 && (n.includes(t) || t.includes(n))) return c;
    }
  }
  return null;
}

export function isDroppedLine(cases, line) {
  return Boolean(findDroppedCase(cases, line));
}

function readDropTarget(path, rel) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (e) { throw new Error(`bank: group ${rel}: ${/** @type {Error} */ (e).message}`); }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (e) { throw new Error(`${path}: not valid UTF-8`, { cause: e }); }
}

function regularFileExists(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${path}: not a regular file`);
  return st !== undefined;
}

function directoryExists(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error(`${path}: not a directory`);
  return st !== undefined;
}

/** @param {string} name @param {string} text @param {{ bank?: string, now?: number }} [opts] */
export function dropLesson(name, text, { bank = BANK, now = Date.now() } = {}) {
  const target = String(text).trim();
  if (!target) return { removed: 0, files: [] };
  return withGroupWriteLock(name, bank, () => {
    const files = [];
    const hd = howtoDir(name, bank);
    const hasHowto = directoryExists(hd);
    const gp = guidePath(name, bank);
    if (regularFileExists(gp)) files.push({ path: gp, rel: 'guide.md' });
    if (hasHowto) for (const f of readdirSync(hd).filter(n => n.endsWith('.md')).sort()) {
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
      const at = new Date(now).toISOString();
      cases.push({ at, text: target, lesson: target, count: 1, status: 'dropped', droppedAt: at });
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

const absentCode = code => code === 'ENOENT' || code === 'ENOTDIR';

function groupDirStat(name, bank) {
  try { return { stat: lstatSync(groupDir(name, bank)) }; }
  catch (e) {
    if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) return { missing: true };
    return { error: /** @type {Error} */ (e).message };
  }
}

export function missingGroupError(name, bank) {
  const st = groupDirStat(name, bank);
  if (st.error) return `group ${name}: ${st.error}`;
  if (st.missing || !st.stat.isDirectory()) return `group ${name} not found`;
  const groupFile = join(groupDir(name, bank), 'group.json');
  try { readFileSync(groupFile, 'utf8'); }
  catch (e) {
    if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) return `group ${name} not found`;
    return `group ${name}: ${/** @type {Error} */ (e).message}`;
  }
  return `group ${name}: invalid group.json`;
}

function isGroupEntry(root, entry) {
  if (!entry.isDirectory()) return false;
  const groupFile = join(root, entry.name, 'group.json');
  try { lstatSync(groupFile); return true; }
  catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
    return !absentCode(code);
  }
}

export function groupNames(bank) {
  const root = groupsRoot(bank);
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch (e) {
    return { names: [], error: `${root}: ${/** @type {Error} */ (e).message}` };
  }
  return { names: entries.filter(e => isGroupEntry(root, e)).map(e => e.name).sort(), error: '' };
}

export function snapshotInboxItems(name, raw) {
  const items = [];
  const malformed = [];
  raw.forEach((line, idx) => {
    let o;
    try { o = JSON.parse(line); }
    catch (e) {
      console.error(`bank: group learn: inbox ${name} line ${idx + 1}: ${/** @type {Error} */ (e).message}`);
      malformed.push({ line, idx });
      return;
    }
    if (o && typeof o === 'object' && typeof o.text === 'string') {
      items.push({
        id: `i${items.length + 1}`,
        at: typeof o.at === 'string' ? o.at : '',
        text: o.text,
        line,
        idx,
        source: typeof o.source === 'string' && o.source ? o.source : 'inbox',
        sourceEventId: typeof o.sourceEventId === 'string' && o.sourceEventId ? o.sourceEventId : null,
        session: typeof o.session === 'string' && o.session ? o.session : null,
        repo: typeof o.repo === 'string' && o.repo ? o.repo : null,
        sourceLink: normalizeSourceLink(o.sourceLink),
        provenance: typeof o.provenance === 'string' && o.provenance ? o.provenance : null,
      });
    } else {
      console.error(`bank: group learn: inbox ${name} line ${idx + 1}: malformed entry`);
      malformed.push({ line, idx });
    }
  });
  return { items, malformed };
}
