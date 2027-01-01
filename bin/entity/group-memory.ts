// Group memory entity: the one owner of group folders, guide, inbox, cases and group.json format.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, renameSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { bankDir, homeDir } from '../infra/roots.ts';
import { cfg } from '../infra/config.ts';
import { load2, writeAtomic } from '../infra/fs.ts';
import { withLock } from '../infra/lock.ts';
import { repoRoot } from '../infra/git.ts';
import { readJson } from '../infra/util.ts';
import { initCacheDir, cacheRoot } from './cache.ts';
import { isRecord } from '../infra/util.ts';
import { stripDash } from './rule-text.ts';

export const groupsRoot = (bank: string = bankDir()) => join(bank, 'groups');
export const mePath = (bank: string = bankDir()) => join(bank, 'me.md');
export const groupDir = (name: string, bank: string = bankDir()) => join(groupsRoot(bank), name);
export const guidePath = (name: string, bank: string = bankDir()) => join(groupDir(name, bank), 'guide.md');
export const inboxPath = (name: string, bank: string = bankDir()) => join(groupDir(name, bank), 'inbox.jsonl');
export const casesPath = (name: string, bank: string = bankDir()) => join(groupDir(name, bank), 'cases.jsonl');
const casesRelPath = (name: string) => `groups/${name}/cases.jsonl`;
export const howtoDir = (name: string, bank: string = bankDir()) => join(groupDir(name, bank), 'howto');

const absentCode = (code: unknown) => code === 'ENOENT' || code === 'ENOTDIR';

const canon = (p: string) => {
  try { return realpathSync(p); }
  catch (e) {
    console.error(`bank: group memory: ${p}: ${(e as Error).message}`);
    return resolve(p);
  }
};
export const existingPath = (p: string) => {
  try { return realpathSync(p); }
  catch (e) {
    if (absentCode((e as NodeJS.ErrnoException)?.code)) return '';
    return canon(p);
  }
};
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);

const expandHome = (p: string) => (p.startsWith('~/') ? join(homeDir(), p.slice(2)) : p);

const isString = (v: unknown): v is string => typeof v === 'string';

function groupShape(value: unknown): { repos: string[]; bots: string[]; autoApply: boolean } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const g = value as Record<string, unknown>;
  if (!Array.isArray(g.repos) || !Array.isArray(g.bots)) return null;
  return { repos: g.repos.filter(isString), bots: g.bots.filter(isString), autoApply: g.autoApply === true };
}

export function isStrictGroupJson(value: unknown): boolean {
  if (!groupShape(value)) return false;
  const g = value as { repos: unknown[]; bots: unknown[] };
  return g.repos.every(isString) && g.bots.every(isString);
}

export interface GroupConfig {
  name: string;
  repos: string[];
  bots: string[];
  autoApply: boolean;
}

export function readGroups(bank: string = bankDir()): GroupConfig[] {
  const root = groupsRoot(bank);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: GroupConfig[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = join(root, e.name, 'group.json');
    if (!existsSync(f)) continue;
    let g: unknown;
    try { g = readJson(f); }
    catch (err) { console.error(`bank: group memory: ${f}: ${(err as Error).message}`); continue; }
    const shape = groupShape(g);
    if (!shape || !isRecord(g)) {
      console.error(`bank: group memory: ${f}: invalid group.json`);
      continue;
    }
    if (g.autoApply !== undefined && typeof g.autoApply !== 'boolean') {
      console.error(`bank: group memory: ${f}: invalid autoApply (expected boolean); treating as false`);
    }
    out.push({ name: e.name, repos: shape.repos.map(expandHome), bots: shape.bots.map(expandHome), autoApply: shape.autoApply });
  }
  return out;
}

function matchedGroups(cwd: string, bank: string): GroupConfig[] {
  const cwdC = canon(cwd), main = repoRoot(cwd), mainC = main ? canon(main) : '';
  const groups = readGroups(bank);
  const byRepo = groups.filter(g => g.repos.some(r => {
    const rc = existingPath(r);
    return rc !== '' && (under(cwdC, rc) || (mainC !== '' && mainC === rc));
  }));
  if (byRepo.length) return byRepo;
  return groups.filter(g => g.bots.some(b => {
    const bc = existingPath(b);
    return bc !== '' && under(cwdC, bc);
  }));
}

type GroupResolution = { kind: 'group'; group: GroupConfig } | { kind: 'multi'; groups: string[] } | { kind: 'none' };

export function resolveGroup(cwd: string, bank: string = bankDir()): GroupResolution {
  const groups = matchedGroups(cwd, bank);
  if (groups.length === 1) return { kind: 'group', group: groups[0] };
  if (groups.length > 1) return { kind: 'multi', groups: groups.map(g => g.name).sort() };
  return { kind: 'none' };
}

const inboxLockDir = (name: string, bank: string) => join(cacheRoot(bank), 'group-inbox', name);
const withInboxLock = (name: string, bank: string, fn: () => any) => {
  initCacheDir(bank);
  return withLock(inboxLockDir(name, bank), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: `group inbox ${name}`,
  });
};

const writeLockDir = (name: string, bank: string) => join(cacheRoot(bank), 'group-write', name);
export const withGroupWriteLock = (name: string, bank: string, fn: () => any) => {
  initCacheDir(bank);
  return withLock(writeLockDir(name, bank), fn, {
    waitMs: cfg('group_memory.inbox_lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('group_memory.inbox_lock_poll_ms'),
    label: `group write ${name}`,
  });
};

function normalizeSourceLink(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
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

export function appendInbox(name: string, text: string, { bank = bankDir(), now = Date.now(), meta }: { bank?: string; now?: number; meta?: { sourceEventId?: string; session?: string; repo?: string; sourceLink?: { sourceId?: string; session?: string; sourceEventId?: string } } } = {}) {
  const entry = { at: new Date(now).toISOString(), text } as Record<string, any>;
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
      const raw = readTextStrict(f);
      for (const line of raw.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        let o;
        try { o = JSON.parse(s); }
        catch (e) { throw new Error(`${f}: ${(e as Error).message}`); }
        if (!o || typeof o !== 'object' || typeof o.text !== 'string') throw new Error(`${f}: malformed line`);
      }
      sep = raw === '' || raw.endsWith('\n') ? '' : '\n';
    }
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, sep + JSON.stringify(entry) + '\n');
  });
  return entry;
}

export function readInbox(name: string, bank: string = bankDir()) {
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
    } catch (e) { console.error(`bank: group inbox ${f}: ${(e as Error).message}`); }
  }
  return out;
}

function readTextStrict(f: string, label = '') {
  try { return readFileSync(f, 'utf8'); }
  catch (e) { throw new Error(`${label ? `bank: ${label} ` : ''}${f}: ${(e as Error).message}`); }
}

const CASE_KEYS = ['rule', 'date'];

type CaseRow = { rule: string; date: string };

function canonicalCaseRow(value: Record<string, unknown>): CaseRow | null {
  if (typeof value.rule !== 'string' || typeof value.date !== 'string') return null;
  const rule = stripDash(value.rule);
  const date = value.date.trim();
  return rule && date ? { rule, date } : null;
}

function legacyDroppedCaseRow(value: Record<string, unknown>): CaseRow | null {
  if (value.status !== 'dropped' || typeof value.lesson !== 'string') return null;
  const rule = stripDash(value.lesson);
  const date = typeof value.droppedAt === 'string' && value.droppedAt.trim()
    ? value.droppedAt.trim()
    : (typeof value.at === 'string' ? value.at.trim() : '');
  return rule && date ? { rule, date } : null;
}

const isLegacyActiveRow = (value: unknown): boolean => (
  isRecord(value) && !Array.isArray(value) && value.status === 'active'
);

export function parseCaseRow(value: unknown): CaseRow | null {
  if (!isRecord(value) || Array.isArray(value) || isLegacyActiveRow(value)) return null;
  return canonicalCaseRow(value) ?? legacyDroppedCaseRow(value);
}

export function isCanonicalCaseRow(value: unknown): boolean {
  if (!isRecord(value) || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== CASE_KEYS.length || !keys.every(k => CASE_KEYS.includes(k))) return false;
  return typeof value.rule === 'string' && stripDash(value.rule) !== '' && typeof value.date === 'string' && value.date.trim() !== '';
}

export function readCases(name: string, bank: string = bankDir()): CaseRow[] {
  const f = casesPath(name, bank);
  if (!existsSync(f)) return [];
  const out: CaseRow[] = [];
  for (const line of readTextStrict(f, 'group cases').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let o: unknown;
    try { o = JSON.parse(s); }
    catch (e) { throw new Error(`bank: group cases ${f}: ${(e as Error).message}`); }
    if (isLegacyActiveRow(o)) continue;
    const row = parseCaseRow(o);
    if (!row) throw new Error(`bank: group cases ${f}: malformed line, needs string rule and date`);
    out.push(row);
  }
  return out;
}

export function readLegacyActiveLines(name: string, bank: string = bankDir()): string[] {
  const f = casesPath(name, bank);
  if (!existsSync(f)) return [];
  const out: string[] = [];
  for (const rawLine of readTextStrict(f, 'group cases').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const s = line.trim();
    if (!s) continue;
    let o: unknown;
    try { o = JSON.parse(s); }
    catch (e) { throw new Error(`bank: group cases ${f}: ${(e as Error).message}`); }
    if (isLegacyActiveRow(o)) out.push(line);
  }
  return out;
}

export function formatCasesContent(cases: Array<{ rule: string; date: string }>, legacyLines: string[] = []): string {
  return [
    ...legacyLines,
    ...cases.map(c => JSON.stringify({ rule: c.rule, date: c.date })),
  ].map(l => `${l}\n`).join('');
}

type CasesMigration = { ok: true; content: string; changed: boolean } | { ok: false; reason: string };

function migrateCasesContent(raw: string): CasesMigration {
  const rows: CaseRow[] = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let o: unknown;
    try { o = JSON.parse(s); }
    catch (e) { return { ok: false, reason: `invalid JSON (${(e as Error).message})` }; }
    if (isLegacyActiveRow(o)) return { ok: false, reason: 'legacy active case row' };
    const row = parseCaseRow(o);
    if (!row) return { ok: false, reason: 'row without a verifiable rule and date' };
    rows.push(row);
  }
  const content = rows.map(r => JSON.stringify({ rule: r.rule, date: r.date }) + '\n').join('');
  return { ok: true, content, changed: content !== raw };
}

export function shareCasesFiles(bank: string = bankDir()): { shared: string[]; refused: Array<{ path: string; reason: string }> } {
  const shared: string[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  const root = groupsRoot(bank);
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch { return { shared, refused }; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = casesPath(entry.name, bank);
    if (!existsSync(file)) continue;
    const rel = casesRelPath(entry.name);
    let outcome: { ok: true } | { ok: false; reason: string };
    try {
      outcome = withGroupWriteLock(entry.name, bank, () => {
        if (!existsSync(file)) return { ok: false as const, reason: 'missing' };
        let raw: string;
        try { raw = readFileSync(file, 'utf8'); }
        catch (e) { return { ok: false as const, reason: (e as Error).message }; }
        const migrated = migrateCasesContent(raw);
        if (!migrated.ok) return { ok: false as const, reason: migrated.reason };
        if (migrated.changed) {
          try { writeAtomic(file, migrated.content); }
          catch (e) { return { ok: false as const, reason: (e as Error).message }; }
        }
        return { ok: true as const };
      });
    } catch (e) {
      refused.push({ path: rel, reason: (e as Error).message });
      continue;
    }
    if (!outcome.ok) {
      if (outcome.reason !== 'missing') refused.push({ path: rel, reason: outcome.reason });
      continue;
    }
    shared.push(rel);
  }
  return { shared, refused };
}

export function snapshotInboxRaw(name: string, bank: string = bankDir()) {
  const f = inboxPath(name, bank);
  if (!existsSync(f)) return [];
  return readTextStrict(f, 'group inbox').split('\n').filter(l => l !== '');
}

export function clearProcessedInbox(name: string, rawSnapshot: string[], bank: string = bankDir()) {
  return withInboxLock(name, bank, () => {
    const f = inboxPath(name, bank);
    const counts = new Map<string, number>();
    for (const l of rawSnapshot) counts.set(l, (counts.get(l) || 0) + 1);
    const current = snapshotInboxRaw(name, bank);
    const keep: string[] = [];
    for (const l of current) {
      const n = counts.get(l) || 0;
      if (n > 0) counts.set(l, n - 1);
      else keep.push(l);
    }
    writeAtomic(f, keep.length ? keep.join('\n') + '\n' : '');
    return keep.length;
  });
}

function replaceFilesTogether(writes: { path: string; content: string }[]) {
  const files = writes.map(w => {
    const st = lstatSync(w.path, { throwIfNoEntry: false });
    return {
      ...w,
      tmp: `${w.path}.tmp-${process.pid}`,
      original: st ? { bytes: readFileSync(w.path), mode: st.mode & 0o7777 } : null,
    };
  });
  const replaced: typeof files = [];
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
    const unrestored: string[] = [];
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
    if (unrestored.length) throw new Error(`${(e as Error).message}; could not restore ${unrestored.join(', ')}`, { cause: e });
    throw e;
  }
}

const normText = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export const normDroppedLine = (s: unknown) => normText(String(s).replace(/^-\s+/, ''));
export function findDroppedCase(cases: Array<Record<string, any>>, line: string): CaseRow | null {
  const n = normDroppedLine(line);
  if (!n) return null;
  for (const c of cases || []) {
    const row = parseCaseRow(c);
    if (!row) continue;
    const t = normText(row.rule);
    if (!t) continue;
    if (n === t) return row;
    if (Math.min(n.length, t.length) >= 12 && (n.includes(t) || t.includes(n))) return row;
  }
  return null;
}

function readDropTarget(path: string, rel: string) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (e) { throw new Error(`bank: group ${rel}: ${(e as Error).message}`); }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (e) { throw new Error(`${path}: not valid UTF-8`, { cause: e }); }
}

function regularFileExists(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${path}: not a regular file`);
  return st !== undefined;
}

function directoryExists(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error(`${path}: not a directory`);
  return st !== undefined;
}

export function dropLesson(name: string, text: string, { bank = bankDir(), now = Date.now() }: { bank?: string; now?: number } = {}) {
  const target = String(text).trim();
  if (!target) return { removed: 0, files: [] };
  return withGroupWriteLock(name, bank, () => {
    const files: { path: string; rel: string }[] = [];
    const hd = howtoDir(name, bank);
    const hasHowto = directoryExists(hd);
    const gp = guidePath(name, bank);
    if (regularFileExists(gp)) files.push({ path: gp, rel: 'guide.md' });
    if (hasHowto) for (const f of readdirSync(hd).filter(n => n.endsWith('.md')).sort()) {
      if (regularFileExists(join(hd, f))) files.push({ path: join(hd, f), rel: `howto/${f}` });
    }
    regularFileExists(casesPath(name, bank));
    const cases = readCases(name, bank);
    const legacyLines = readLegacyActiveLines(name, bank);
    const loaded = files.map(f => ({ ...f, text: readDropTarget(f.path, f.rel) }));
    let removed = 0;
    const changed: string[] = [];
    const writes: { path: string; content: string }[] = [];
    for (const { path, rel, text: content } of loaded) {
      const lines = content.split('\n');
      const keep: string[] = [];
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
    const key = normDroppedLine(target);
    if (!cases.some(c => normText(c.rule) === key)) {
      const at = new Date(now).toISOString();
      cases.push({ rule: stripDash(target), date: at });
      mkdirSync(groupDir(name, bank), { recursive: true });
      writes.push({ path: casesPath(name, bank), content: formatCasesContent(cases, legacyLines) });
    }
    replaceFilesTogether(writes);
    return { removed, files: changed };
  });
}

const SUBAGENT_DROP_SECTIONS = new Set(['## Replies', '## Decisions']);
function stripSubagentSections(text: string) {
  const out: string[] = [];
  let dropping = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) dropping = SUBAGENT_DROP_SECTIONS.has(line.trimEnd());
    if (!dropping) out.push(line);
  }
  return out.join('\n').trim();
}
function keepSubagentSections(text: string) {
  const out: string[] = [];
  let keeping = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) keeping = SUBAGENT_DROP_SECTIONS.has(line.trimEnd());
    if (keeping) out.push(line);
  }
  return out.join('\n').trim();
}
export function meDroppedSectionsText(bank: string = bankDir()) {
  const p = mePath(bank);
  if (!existsSync(p)) return '';
  const text = keepSubagentSections(load2(p).trim());
  return text ? `# How I work (me.md — Replies & Decisions)\n\n${text}` : '';
}
const meBlock = (bank: string, mode?: string) => {
  const p = mePath(bank);
  if (!existsSync(p)) return '';
  const raw = load2(p).trim();
  const text = mode === 'subagent' || mode === 'worker' ? stripSubagentSections(raw) : raw;
  return text ? `# How I work (me.md)\n\n${text}` : '';
};
const guideBlock = (name: string, bank: string) => {
  const p = guidePath(name, bank);
  if (!existsSync(p)) return '';
  const text = load2(p).trim();
  return text ? `# Group ${name} guide\n\n${text}` : '';
};
const inboxBlock = (name: string, bank: string) => {
  const entries = readInbox(name, bank);
  if (!entries.length) return '';
  return `## Said today\n` + entries.map(e => `- ${e.text}`).join('\n');
};
const multiBlock = (groups: GroupConfig[]) => `# Groups\n\nYou look after several groups. Before you answer about one, run \`bank context group <name>\`:\n` + groups.map(g => `- ${g.name}: ${g.repos.map(r => basename(r)).join(', ')}`).join('\n');

export function groupContextBlocks({ cwd, mode, bank = bankDir() }: { cwd?: string; mode?: string; bank?: string } = {}) {
  const me = meBlock(bank, mode), groups = matchedGroups(cwd as string, bank);
  const blocks = [me];
  if (groups.length === 1) blocks.push(mode === 'main' ? inboxBlock(groups[0].name, bank) : guideBlock(groups[0].name, bank));
  else if (groups.length > 1) blocks.push(multiBlock(groups));
  return blocks.filter(Boolean);
}

export function guideText(cwd: string, bank: string = bankDir()) {
  const groups = matchedGroups(cwd, bank);
  return groups.length === 1 ? guideBlock(groups[0].name, bank) : '';
}

export function inboxText(cwd: string, bank: string = bankDir()) {
  const groups = matchedGroups(cwd, bank);
  return groups.length === 1 ? inboxBlock(groups[0].name, bank) : '';
}

export function groupListText(cwd: string, bank: string = bankDir()) {
  const groups = matchedGroups(cwd, bank);
  return groups.length > 1 ? multiBlock(groups) : '';
}

export function groupNotebook(name: string, bank: string = bankDir()) {
  if (!existsSync(groupDir(name, bank))) return '';
  return [guideBlock(name, bank), inboxBlock(name, bank)].filter(Boolean).join('\n\n');
}

function groupDirStat(name: string, bank: string): { stat?: ReturnType<typeof lstatSync>; missing?: boolean; error?: string } {
  try { return { stat: lstatSync(groupDir(name, bank)) }; }
  catch (e) {
    if (absentCode((e as NodeJS.ErrnoException)?.code)) return { missing: true };
    return { error: (e as Error).message };
  }
}

export function missingGroupError(name: string, bank: string) {
  const st = groupDirStat(name, bank);
  if (st.error) return `group ${name}: ${st.error}`;
  if (st.missing || !st.stat?.isDirectory()) return `group ${name} not found`;
  const groupFile = join(groupDir(name, bank), 'group.json');
  try { readFileSync(groupFile, 'utf8'); }
  catch (e) {
    if (absentCode((e as NodeJS.ErrnoException)?.code)) return `group ${name} not found`;
    return `group ${name}: ${(e as Error).message}`;
  }
  return `group ${name}: invalid group.json`;
}

function isGroupEntry(root: string, entry: { isDirectory: () => boolean; name: string }) {
  if (!entry.isDirectory()) return false;
  const groupFile = join(root, entry.name, 'group.json');
  try { lstatSync(groupFile); return true; }
  catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return !absentCode(code);
  }
}

export function groupNames(bank: string) {
  const root = groupsRoot(bank);
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch (e) {
    return { names: [], error: `${root}: ${(e as Error).message}` };
  }
  return { names: entries.filter(e => isGroupEntry(root, e)).map(e => e.name).sort(), error: '' };
}

interface InboxSnapshotItem {
  id: string;
  at: string;
  text: string;
  line: string;
  idx: number;
  source: string;
  sourceEventId: string | null;
  session: string | null;
  repo: string | null;
  sourceLink: ReturnType<typeof normalizeSourceLink>;
  provenance: string | null;
}

export function snapshotInboxItems(name: string, raw: string[]) {
  const items: InboxSnapshotItem[] = [];
  const malformed: Array<{ line: string; idx: number }> = [];
  raw.forEach((line, idx) => {
    let o: unknown;
    try { o = JSON.parse(line); }
    catch (e) {
      console.error(`bank: group learn: inbox ${name} line ${idx + 1}: ${(e as Error).message}`);
      malformed.push({ line, idx });
      return;
    }
    if (isRecord(o) && typeof o.text === 'string') {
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
