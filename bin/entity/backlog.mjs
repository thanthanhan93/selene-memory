import { existsSync, readdirSync, mkdirSync, writeFileSync, renameSync, rmSync, linkSync, unlinkSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BANK } from '../infra/roots.mjs';
import { branch, worktrees } from '../infra/git.mjs';
import { cacheRoot, initCacheDir, readSyncCache, syncKey } from './cache.mjs';
import { overviewPath } from './note.mjs';
import { isDir, load2, load, clip } from '../infra/fs.mjs';
import { FM_RE, parse, setFm } from '../infra/frontmatter.mjs';
import { withLock } from '../infra/lock.mjs';
import { ageText, today, clock, DATE_RE } from '../infra/time.mjs';
import { cfg, DAY_MS } from '../infra/config.mjs';


export const COLORS = ['teal', 'indigo', 'amber', 'rose', 'sky', 'lime', 'violet', 'orange', 'cyan', 'pink', 'emerald', 'purple'];
/** @param {{tags?: unknown} | null | undefined} fm */
export const tagsOf = fm => [...new Set((Array.isArray(fm?.tags) ? /** @type {unknown[]} */ (fm.tags) : String(fm?.tags || '').split(',')).map(x => String(x).trim()).filter(Boolean))];
/** @param {{color?: unknown} | null | undefined} fm */
export const colorOf = fm => typeof fm?.color === 'string' ? fm.color.trim() : '';
/** @param {string} content @param {string[]} tags */
export const setTags = (content, tags) => setFm(content, { tags: tags.length ? [...new Set(tags)].join(', ') : null });

export const claimKey = () => branch() || null;
/** @param {string} [dir] */
export const worktreeBranch = dir => /\/\.worktrees\/([^/]+)/.exec(dir || '')?.[1] || '';

/**
 * @typedef {{ pr?: number | null, prState?: string | null, base?: string, at?: string, ghOk?: boolean, openTodos?: number, ci?: { state: string, pushAt?: string | null, greenAt?: string | null, at?: string } }} SyncCacheEntry
 * @typedef {{ branch: string, checkout: string, linked: string }} BacklogLink
 * @typedef {{ path: string, branch: string, main: boolean, commitMs: number }} WorktreeInfo
 * @typedef {{ id: string, key?: string, title: string, todos: string[], todoDone: number, todoTotal: number, owner: string, intent: string, parent: string | null, body: string, kind: string, status: string, assignee: string, waitsOn: string, dispatch: string, color: string, tags: string[], changedMs: number | null, idle: number | null, idleTier: string, checkout: string, linked: string, done?: boolean, state?: string, reason?: string, flags?: string[], drift?: string, pr?: number | null, cachedAt?: string }} BacklogItem
 */

/** @param {string} proj @param {string} [bank] */
export const bdir = (proj, bank = BANK) => (bank === BANK ? join(BANK, 'work', proj, 'backlog') : join(bank, 'work', proj, 'backlog'));
/** @param {string} proj @param {string} id @param {string} [bank] */
export const itemPath = (proj, id, bank = BANK) => join(bdir(proj, bank), id + '.md');
/** @param {string} proj @param {string} id @param {string} [bank] */
export const claimPath = (proj, id, bank = BANK) => join(bdir(proj, bank), id + '.claim');
/** @param {string} proj @param {string} id @param {string} date */
export const donePath = (proj, id, date) => join(bdir(proj), 'done', `${id}-${date}.md`);
/** @param {string} proj @param {string} id */
export const itemRel = (proj, id) => `work/${proj}/backlog/${id}.md`;
/** @param {string} proj */
export const bdirRel = proj => `work/${proj}/backlog/`;
/** @param {string} proj @param {string} id */
export const isOpen = (proj, id) => existsSync(itemPath(proj, id));
const DONE_NAME = /^(.+)-(\d{4})-(\d{2})-(\d{2})\.md$/;
const DONE_BRANCH = /, branch (\S+)\s*$/;
const DONE_PR = /\bPR\s*#?(\d+)\b/i;
const OPEN_TODO = /^\s*-\s*\[ \]\s*(.*)$/;
const DONE_TODO = /^\s*-\s*\[[xX]\]\s*(.*)$/;
export const STATUSES = ['triage', 'todo', 'ready', 'running', 'review', 'blocked', 'done'];
export const DISPATCHER_LANES = new Set(['running', 'review', 'blocked', 'done']);
const FM_SHOW_ORDER = ['key', 'created', 'kind', 'status', 'assignee', 'waits-on', 'dispatch', 'source'];
/** @param {string} d @returns {RegExpMatchArray[]} */
const doneNames = d => /** @type {RegExpMatchArray[]} */ ((existsSync(d) ? readdirSync(d) : []).map(n => n.match(DONE_NAME)).filter(Boolean));
/** @param {string} proj @returns {(id: string) => boolean} */
export const doneChecker = proj => {
  const d = join(bdir(proj), 'done');
  const ids = new Set(doneNames(d).map(m => m[1]));
  return id => ids.has(id);
};
/** @param {string} bank @param {string} proj */
export function listDoneIn(bank, proj) {
  const d = join(bank, 'work', proj, 'backlog', 'done');
  if (!existsSync(d)) return [];
  return doneNames(d).map(m => {
    const file = join(d, m[0]);
    return { id: m[1], date: `${m[2]}-${m[3]}-${m[4]}`, file, rel: `work/${proj}/backlog/done/${m[0]}`, text: load2(file) || '' };
  });
}
/** @param {string} proj @param {number} [days] @param {number} [now] */
export const doneItems = (proj, days = cfg('windows.backlog_done_days'), now = Date.now()) => {
  const d = join(bdir(proj), 'done');
  if (!existsSync(d)) return [];
  const out = [];
  for (const f of readdirSync(d)) {
    const m = f.match(DONE_NAME);
    if (!m || new Date(+m[2], +m[3] - 1, +m[4]).getTime() < now - days * DAY_MS) continue;
    const lines = (load2(join(d, f)) || '').split(/\r?\n/);
    const done = lines.filter(l => l.startsWith('Done:')).at(-1) || '';
    const openTodos = /** @type {RegExpMatchArray[]} */ (lines.map(l => l.match(OPEN_TODO)).filter(Boolean)).map(x => x[1]);
    out.push({ id: m[1], date: `${m[2]}-${m[3]}-${m[4]}`, branch: done.match(DONE_BRANCH)?.[1] || '', openTodos });
  }
  return out;
};
/** @param {string} proj */
export const doneParents = proj => {
  const open = items(proj, { states: false }), openIds = new Set(open.map(x => x.id)), d = join(bdir(proj), 'done');
  const blocked = new Set(open.map(x => x.parent).filter(Boolean)), listed = new Set();
  for (const f of existsSync(d) ? readdirSync(d) : []) {
    const m = f.match(DONE_NAME);
    if (!m || openIds.has(m[1])) continue;
    const par = parentOf({ body: load2(join(d, f)) || '' });
    if (par) listed.add(par);
  }
  return [...listed].filter(id => !blocked.has(id) && openIds.has(id)).sort();
};
/** @param {string} p @param {{ target: string }[]} todos */
export const closedTargets = (p, todos) => {
  const isDone = doneChecker(p);
  return new Set(todos.map(t => t.target).filter(id => !isOpen(p, id) && isDone(id)));
};
/** @param {string} branch @param {string} checkout @param {string} [iso] */
export const linkText = (branch, checkout, iso = new Date().toISOString()) => `${branch}\ncheckout: ${checkout}\nlinked: ${iso}\n`;
/** @param {string} evidence @param {string} [branch] */
export const doneLine = (evidence, branch = '') => `Done: ${evidence}${branch ? `, branch ${branch}` : ''}`;
/** @param {string} [text] */
const lastDoneLine = text => String(text || '').split(/\r?\n/).filter(l => l.startsWith('Done:')).at(-1) || '';
/** @param {string} [text] */
export const doneBranch = text => lastDoneLine(text).match(DONE_BRANCH)?.[1] || '';
/** @param {string} [text] @returns {number | null} */
export const donePr = text => {
  const m = lastDoneLine(text).match(DONE_PR);
  return m ? Number(m[1]) : null;
};

/** @param {string} date @param {string} [touched] @returns {{ finishedAt: string, dateOnly: boolean }} */
export function doneFinishedAt(date, touched = '') {
  const ms = typeof touched === 'string' && touched.trim() ? Date.parse(touched.trim()) : NaN;
  if (!Number.isNaN(ms) && today(new Date(ms)) === date) {
    return { finishedAt: new Date(ms).toISOString(), dateOnly: false };
  }
  return { finishedAt: date, dateOnly: true };
}

/** @param {{ finishedAt?: string, finishedDateOnly?: boolean }} item */
function finishSortMs(item) {
  if (!item.finishedDateOnly && item.finishedAt) {
    const ms = Date.parse(item.finishedAt);
    if (!Number.isNaN(ms)) return ms;
  }
  const m = String(item.finishedAt || '').slice(0, 10).match(DATE_RE);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0;
}

/**
 * @template {{ id: string, parent?: string, finishedAt?: string, finishedDateOnly?: boolean }} T
 * @param {T[]} doneList
 * @param {Set<string> | Iterable<string>} [openIds]
 * @returns {Array<{ key: string, parent: string, parentOpen: boolean, finishedAt: string, finishedDateOnly: boolean, items: T[] }>}
 */
export function groupDoneItems(doneList, openIds = []) {
  const openSet = openIds instanceof Set ? openIds : new Set(openIds);
  const sorted = [...doneList].sort((a, b) => finishSortMs(b) - finishSortMs(a) || String(a.id || '').localeCompare(String(b.id || '')));
  const doneById = new Map(sorted.map(it => [it.id, it]));
  /** @type {Array<{ key: string, parent: string, parentOpen: boolean, finishedAt: string, finishedDateOnly: boolean, items: T[] }>} */
  const groups = [];
  /** @type {Map<string, (typeof groups)[number]>} */
  const byParent = new Map();

  for (const it of sorted) {
    const parent = it.parent || '';
    if (parent) {
      let g = byParent.get(parent);
      if (!g) {
        const parentOpen = openSet.has(parent);
        const finSrc = (!parentOpen && doneById.get(parent)) || it;
        g = {
          key: parent,
          parent,
          parentOpen,
          finishedAt: finSrc.finishedAt || '',
          finishedDateOnly: Boolean(finSrc.finishedDateOnly),
          items: [],
        };
        byParent.set(parent, g);
        groups.push(g);
      }
      g.items.push(it);
    } else {
      groups.push({
        key: it.id,
        parent: '',
        parentOpen: false,
        finishedAt: it.finishedAt || '',
        finishedDateOnly: Boolean(it.finishedDateOnly),
        items: [it],
      });
    }
  }

  return groups.sort((a, b) => finishSortMs(b) - finishSortMs(a) || a.key.localeCompare(b.key));
}
/** @param {string} proj @param {string} id @param {string} [bank] */
export const ownerOf = (proj, id, bank = BANK) => load2(claimPath(proj, id, bank)).split('\n')[0].trim();
/** @param {string} proj @param {string} id @returns {BacklogLink | null} */
export const linkOf = (proj, id) => {
  if (!existsSync(claimPath(proj, id))) return null;
  const lines = load2(claimPath(proj, id)).split(/\r?\n/);
  /** @param {string} k */
  const val = k => lines.find(l => l.startsWith(k + ':'))?.slice(k.length + 1).trim() || '';
  const branch = ownerOf(proj, id), checkout = val('checkout'), linked = val('linked');
  return branch && checkout && linked ? { branch, checkout, linked } : null;
};
/** @param {string} proj @param {string} owner @param {string} [bank] */
export const claimedBy = (proj, owner, bank = BANK) => {
  const d = bdir(proj, bank);
  /** @type {string[]} */
  let ents; try { ents = readdirSync(d); } catch { ents = []; }
  const f = ents.find(f => f.endsWith('.claim') && ents.includes(`${f.slice(0, -6)}.md`)
    && ownerOf(proj, f.slice(0, -6), bank) === owner);
  return f ? f.slice(0, -6) : '';
};
/** @param {string[]} ls */
const headerEnd = ls => { const i = ls.findIndex(l => /^##\s+/.test(l)); return i < 0 ? ls.length : i; };
/** @param {string} [body] */
const headerLines = (body = '') => { const ls = body.split(/\r?\n/); return ls.slice(0, headerEnd(ls)); };
/** @param {string} body @param {string} name */
const fieldOf = (body, name) => {
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`);
  for (const l of headerLines(body)) {
    const m = l.match(re);
    if (m) return m[1].trim();
  }
  return '';
};
/** @param {string} body */
export const intentOf = body => fieldOf(body, 'Intent');
/** @param {string} body */
export const planOf = body => fieldOf(body, 'Plan');
/** @param {string} proj @param {string} [bank] */
export function readProjectItems(proj, bank = BANK) {
  const d = bdir(proj, bank);
  if (!proj || !existsSync(d)) return [];
  const byId = new Map();
  /** @param {string} id @param {string} file @param {boolean} done */
  const readMeta = (id, file, done) => {
    const p = load(file);
    const body = p?.body || '';
    const kind = KINDS.includes(p?.fm?.kind) ? p?.fm?.kind : '';
    const measure = fieldOf(body, 'Measure');
    const cause = fieldOf(body, 'Cause') || body.match(/^Cause:[ \t]*(.*)$/m)?.[1]?.trim() || '';
    return { id, done, kind, measure, cause };
  };
  const dd = join(d, 'done');
  for (const m of doneNames(dd).sort((a, b) => a[0].localeCompare(b[0]))) byId.set(m[1], readMeta(m[1], join(dd, m[0]), true));
  for (const f of readdirSync(d).sort()) {
    if (!f.endsWith('.md') || f === 'README.md' || isDir(join(d, f))) continue;
    const id = f.slice(0, -3);
    byId.set(id, readMeta(id, join(d, f), false));
  }
  return [...byId.values()];
}
/** @param {string[]} lines @param {string} name */
export function sectionBounds(lines, name) {
  const re = new RegExp(`^##\\s+${name}\\s*$`, 'i');
  const start = lines.findIndex(l => re.test(l.trim()));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}
/** @param {string} [body] */
export function notesOf(body = '') {
  const ls = body.split(/\r?\n/), b = sectionBounds(ls, 'Notes');
  return b ? ls.slice(b.start + 1, b.end).join('\n').trim() : '';
}
/** @param {string} [body] */
export function commentsOf(body = '') {
  const ls = body.split(/\r?\n/), b = sectionBounds(ls, 'Comments');
  if (!b) return [];
  const out = [];
  for (const l of ls.slice(b.start + 1, b.end)) {
    if (/^\s*-\s+/.test(l)) out.push(l.trim());
    else if (l.trim() && out.length) out[out.length - 1] += `\n${l}`;
  }
  return out;
}
/** @param {string} line @returns {{ date: string, time: string, author: string, text: string } | null} */
export function parseComment(line) {
  const m = String(line || '').match(/^-\s+(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?\s+([^:]{1,40}):\s*([\s\S]*)$/);
  return m ? { date: m[1], time: m[2] || '', author: m[3].trim(), text: m[4].trim() } : null;
}
/** @param {string} [body] @returns {{ done: boolean, text: string }[]} every Todo line of the ticket header, open and closed, in file order */
export function todoItems(body = '') {
  const ls = body.split(/\r?\n/), { ti, end } = parseTodoBlock(ls);
  if (ti < 0) return [];
  /** @type {{ done: boolean, text: string }[]} */
  const out = [];
  for (const l of ls.slice(ti + 1, end)) {
    const om = l.match(OPEN_TODO), dm = om ? null : l.match(DONE_TODO);
    if (om || dm) out.push({ done: !om, text: (om || /** @type {RegExpMatchArray} */ (dm))[1] });
    else if (/^[ \t]+\S/.test(l) && out.length) out[out.length - 1].text += `\n${l.trim()}`;
  }
  return out;
}
/** @param {string} line */
export const commentText = line => String(line || '').replace(/^-\s+\S+\s+\d{2}:\d{2}\s+[^:]+:\s*/, '').trim();
/** @param {string} author @param {string} text @param {Date} [d] */
export const formatComment = (author, text, d = new Date()) => `- ${today(d)} ${clock(d)} ${author}: ${String(text).replace(/[\r\n]+/g, ' ').trim()}`;
/** @param {string} content @param {string} line */
export function appendComment(content, line) {
  const m = content.match(FM_RE), head = m ? m[0] : '', body = m ? content.slice(head.length) : content;
  const ls = body.split(/\r?\n/), b = sectionBounds(ls, 'Comments');
  if (!b) {
    const base = body.replace(/\s+$/, '');
    return `${head}${base ? `${base}\n` : ''}## Comments\n${line}\n`;
  }
  let at = b.end;
  while (at > b.start + 1 && !ls[at - 1].trim()) at--;
  ls.splice(at, 0, line);
  return `${head}${ls.join('\n').replace(/\n*$/, '\n')}`;
}
const HEADER_ORDER = ['Intent', 'Parent', 'Measure', 'Cause', 'catchable'];
/** @param {string} content @param {string} name @param {string} value */
export function setHeaderField(content, name, value) {
  const m = content.match(FM_RE), head = m ? m[0] : '', body = m ? content.slice(head.length) : content;
  const ls = body.split(/\r?\n/), end = headerEnd(ls), hdr = ls.slice(0, end);
  const idx = hdr.findIndex(l => new RegExp(`^${name}:`, 'i').test(l));
  if (idx >= 0) { ls[idx] = `${name}: ${value}`; return head + ls.join('\n'); }
  const rank = HEADER_ORDER.indexOf(name);
  let after = hdr.findIndex(l => /^#\s+/.test(l));
  for (let i = 0; i < rank; i++) {
    const k = hdr.findIndex(l => new RegExp(`^${HEADER_ORDER[i]}:`, 'i').test(l));
    if (k > after) after = k;
  }
  ls.splice(after >= 0 ? after + 1 : 0, 0, `${name}: ${value}`);
  return head + ls.join('\n');
}
/** @param {string} content @param {string} name */
export function removeHeaderField(content, name) {
  const m = content.match(FM_RE), head = m ? m[0] : '', body = m ? content.slice(head.length) : content;
  const ls = body.split(/\r?\n/), end = headerEnd(ls);
  const idx = ls.slice(0, end).findIndex(l => new RegExp(`^${name}:`, 'i').test(l));
  if (idx >= 0) ls.splice(idx, 1);
  return head + ls.join('\n');
}
/** @param {string} content @param {string | null} parent */
export const setParent = (content, parent) => parent === null ? removeHeaderField(content, 'Parent') : setHeaderField(content, 'Parent', parent);
/** @param {string} content @param {string} intent */
export const setIntent = (content, intent) => setHeaderField(content, 'Intent', intent);
/** @param {string} content @param {string} cause */
export const setCause = (content, cause) => setHeaderField(content, 'Cause', cause);
/** @param {string} content @param {string} catchable */
export const setCatchable = (content, catchable) => setHeaderField(content, 'catchable', catchable);
/** @param {string[]} ls */
function parseTodoBlock(ls) {
  const sec = headerEnd(ls);
  const ti = ls.slice(0, sec).findIndex(l => /^Todo:[ \t]*$/i.test(l.trim()));
  /** @type {string[]} */
  const open = [];
  /** @type {string[]} */
  const closed = [];
  /** @type {string[] | null} */
  let last = null;
  let end = ti >= 0 ? ti + 1 : -1;
  if (ti >= 0) {
    while (end < sec) {
      const l = ls[end];
      const om = l.match(OPEN_TODO);
      const dm = om ? null : l.match(DONE_TODO);
      if (om) { last = open; open.push(om[1]); end++; }
      else if (dm) { last = closed; closed.push(dm[1]); end++; }
      else if (/^[ \t]+\S/.test(l) && last) { last[last.length - 1] += `\n${l}`; end++; }
      else if (!l.trim() && end + 1 < sec && (OPEN_TODO.test(ls[end + 1]) || DONE_TODO.test(ls[end + 1]))) end++;
      else break;
    }
  }
  return { ti, end, sec, open, closed };
}
/** @param {unknown} raw @param {number} openCount @returns {{ ok: true, index: number } | { ok: false, error: string }} */
function parseTodoIndex(raw, openCount) {
  const n = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw ?? '').trim()) ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > openCount) {
    return { ok: false, error: openCount ? `todo index ${raw} out of range (1..${openCount})` : 'no open todo lines' };
  }
  return { ok: true, index: n - 1 };
}
/** @param {string} content @param {{ done?: (number | string)[], add?: string[], replace?: { index: number | string, text: string }[] }} [opts] @returns {{ ok: true, content: string } | { ok: false, error: string }} */
export function updateTodos(content, { done = [], add = [], replace = [] } = {}) {
  const m = content.match(FM_RE), head = m ? m[0] : '', body = m ? content.slice(head.length) : content;
  const ls = body.split(/\r?\n/), { ti, end, sec, open, closed } = parseTodoBlock(ls);
  const working = [...open];
  const replaced = new Set();
  for (const entry of replace) {
    const idx = parseTodoIndex(entry?.index, open.length);
    if (!idx.ok) return /** @type {{ ok: false, error: string }} */ (idx);
    const text = String(entry?.text ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!text) return { ok: false, error: 'replacement todo text must be non-empty' };
    replaced.add(idx.index);
    const current = working[idx.index];
    const attachedAt = current.indexOf('\n');
    working[idx.index] = attachedAt >= 0 ? text + current.slice(attachedAt) : text;
  }
  const mark = new Set();
  for (const raw of done) {
    const idx = parseTodoIndex(raw, open.length);
    if (!idx.ok) return /** @type {{ ok: false, error: string }} */ (idx);
    if (replaced.has(idx.index)) return { ok: false, error: `cannot both --done and --replace todo index ${idx.index + 1}` };
    mark.add(idx.index);
  }
  /** @type {string[]} */
  const nextOpen = [];
  const nextClosed = [...closed];
  working.forEach((text, i) => { if (mark.has(i)) nextClosed.push(text); else nextOpen.push(text); });
  for (const text of add) nextOpen.push(text);
  const block = ['Todo:', ...nextOpen.map(t => `- [ ] ${t}`), ...nextClosed.map(t => `- [x] ${t}`)];
  if (ti >= 0) ls.splice(ti, end - ti, ...block);
  else ls.splice(sec, 0, ...block);
  return { ok: true, content: head + ls.join('\n').replace(/\n*$/, '\n') };
}
/** @param {string} content @param {string} evidence @param {string} [branch] */
export function markDoneContent(content, evidence, branch = '') {
  const next = setFm(content, { status: 'done', 'waits-on': null });
  return `${next.replace(/\n*$/, '')}\n\n${doneLine(evidence, branch)}\n`;
}
/** @param {string} s @param {number} max */
function clipBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  if (max <= 0) return '';
  const rawSuffix = '… [truncated]';
  const suffix = max >= Buffer.byteLength(rawSuffix, 'utf8') ? rawSuffix : '';
  const limit = max - Buffer.byteLength(suffix, 'utf8');
  let out = Buffer.from(s, 'utf8').subarray(0, limit).toString('utf8');
  while (Buffer.byteLength(out, 'utf8') > limit || out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out + suffix;
}
/** @param {string} content @param {string} id @param {{ maxComments?: number, maxCommentBytes?: number, maxNotesBytes?: number }} [opts] */
export function formatShow(content, id, { maxComments = cfg('backlog.show_comments_max_count'), maxCommentBytes = cfg('backlog.show_comment_max_bytes'), maxNotesBytes = cfg('backlog.show_notes_max_bytes') } = {}) {
  const { fm, body } = parse(content), out = [];
  if (fm && Object.keys(fm).length) {
    const keys = [...FM_SHOW_ORDER.filter(k => k in fm), ...Object.keys(fm).filter(k => !FM_SHOW_ORDER.includes(k))];
    out.push('---', ...keys.map(k => `${k}: ${Array.isArray(fm[k]) ? `[${fm[k].join(', ')}]` : fm[k]}`), '---');
  }
  const hdr = headerLines(body);
  const key = typeof fm?.key === 'string' ? fm.key.trim() : '';
  const title = hdr.find(l => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || id;
  out.push(key ? `# ${key} ${title}` : `# ${title}`);
  const intent = intentOf(body); if (intent) out.push(`Intent: ${intent}`);
  const parent = parentOf({ body }); if (parent) out.push(`Parent: ${parent}`);
  const plan = planOf(body); if (plan) out.push(`Plan: ${plan}`);
  const { open } = parseTodoBlock(body.split(/\r?\n/));
  if (open.length) out.push('Todo:', ...open.map((t, i) => `${i + 1}. [ ] ${t}`));
  const header = clipBytes(out.join('\n'), maxNotesBytes);
  out.length = 0;
  out.push(header);
  const notes = notesOf(body);
  if (notes) out.push('## Notes', clipBytes(notes, maxNotesBytes));
  const comments = commentsOf(body);
  if (comments.length) {
    out.push('## Comments');
    if (comments.length > maxComments) out.push(`${comments.length - maxComments} older comments`);
    for (const c of comments.slice(-maxComments)) out.push(clipBytes(c, maxCommentBytes));
  }
  return out.join('\n') + '\n';
}
/** @param {string} file @param {string} content */
export function writeAtomic(file, content) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  writeFileSync(tmp, content);
  try { renameSync(tmp, file); }
  catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
/** @template T @param {string} dir @param {string} label @param {() => T} fn @param {{ failOpenSetup?: boolean, bank?: string }} [opts] @returns {T} */
function withBacklogLock(dir, label, fn, { failOpenSetup = false, bank = BANK } = {}) {
  let setupOk = true;
  try {
    initCacheDir(bank);
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    if (!failOpenSetup) throw e;
    setupOk = false;
  }
  if (!setupOk) return fn();
  return withLock(dir, fn, {
    waitMs: cfg('timeouts.lock_wait_ms'),
    staleMs: cfg('timeouts.lock_stale_ms'),
    pollMs: cfg('timeouts.lock_poll_ms'),
    label,
  });
}
/** @template T @param {string} proj @param {string} id @param {() => T} fn @param {{ failOpenSetup?: boolean, bank?: string }} [opts] @returns {T} */
export function withItemLock(proj, id, fn, opts) {
  const bank = opts?.bank ?? BANK;
  return withBacklogLock(join(cacheRoot(bank), 'backlog', proj, id), itemRel(proj, id), fn, opts);
}
/** @template T @param {string} proj @param {() => T} fn @param {{ failOpenSetup?: boolean, bank?: string }} [opts] @returns {T} */
export function withKeyLock(proj, fn, opts) {
  return withBacklogLock(join(cacheRoot(opts?.bank ?? BANK), 'backlog', proj, '_key'), bdirRel(proj), fn, opts);
}
/** @param {string} path @param {(content: string) => Record<string, any>} fn @returns {Record<string, any>} */
function mutateFile(path, fn) {
  const content = readFileSync(path, 'utf8');
  const res = fn(content);
  if (!res.ok) return res;
  if (res.content !== undefined && res.content !== content) writeAtomic(path, setFm(res.content, { touched: new Date().toISOString() }));
  return res;
}
/** @param {string} proj @param {string} id @param {(content: string) => Record<string, any>} fn @param {{ failOpenSetup?: boolean, bank?: string }} [opts] @returns {Record<string, any>} */
export function mutateItem(proj, id, fn, { failOpenSetup = false, bank = BANK } = {}) {
  return withItemLock(proj, id, () => {
    const path = itemPath(proj, id, bank);
    if (!existsSync(path)) return { ok: false, code: 2, error: `unknown item ${id}; run backlog list` };
    return mutateFile(path, fn);
  }, { failOpenSetup, bank });
}
/**
 * Resolves a ref to one item file, open or done: an open id or key first, then a done item's key, then the latest done file of that id.
 * @param {string} proj @param {string} ref @param {string} [bank] @returns {{ id: string, file: string, done: boolean } | null}
 */
export function resolveItemFile(proj, ref, bank = BANK) {
  const open = resolveItemId(proj, ref, bank);
  if (open) return { id: open, file: itemPath(proj, open, bank), done: false };
  const raw = String(ref || '').trim(), dd = join(bdir(proj, bank), 'done');
  const done = doneNames(dd).sort((a, b) => b[0].localeCompare(a[0]));
  const byKey = ITEM_KEY_RE.test(raw) ? done.find(m => String(load(join(dd, m[0]))?.fm?.key || '').trim().toUpperCase() === raw.toUpperCase()) : undefined;
  const hit = byKey || (okId(raw) ? done.find(m => m[1] === raw) : undefined);
  return hit ? { id: hit[1], file: join(dd, hit[0]), done: true } : null;
}
/** Mutates the exact open or done file a ref names, re-resolved under the item lock so a concurrent close cannot redirect the write. @param {string} proj @param {string} ref @param {(content: string) => Record<string, any>} fn @param {{ bank?: string }} [opts] @returns {Record<string, any>} */
export function mutateItemRef(proj, ref, fn, { bank = BANK } = {}) {
  const unknown = { ok: false, code: 2, error: `unknown item ${ref}; run backlog list` };
  const first = resolveItemFile(proj, ref, bank);
  if (!first) return unknown;
  return withItemLock(proj, first.id, () => {
    const now = resolveItemFile(proj, ref, bank);
    return now?.id === first.id ? mutateFile(now.file, fn) : unknown;
  }, { bank });
}
/** @param {string} proj @param {string} id @param {{ date?: string | Date, evidence?: string, branch?: string, checkOwner?: ((owner: string) => string | null | undefined) | null, force?: boolean, failOpenLockSetup?: boolean, refuseOpenTodos?: boolean }} [opts] */
export function closeItem(proj, id, { date, evidence, branch = '', checkOwner = null, force = false, failOpenLockSetup = false, refuseOpenTodos = false } = {}) {
  const src = itemPath(proj, id), dest = donePath(proj, id, /** @type {string} */ (date));
  return withItemLock(proj, id, () => {
    if (!existsSync(src)) return { ok: false, reason: 'missing' };
    const curOwner = ownerOf(proj, id);
    if (checkOwner) {
      const denied = checkOwner(curOwner);
      if (denied) return { ok: false, reason: 'taken', message: denied };
    }
    if (existsSync(dest)) return { ok: false, reason: 'exists' };
    if (!force) {
      const children = openChildren(proj, id);
      if (children.length) return { ok: false, reason: 'children', children };
    }
    const raw = readFileSync(src, 'utf8');
    const parsed = parse(raw), body = parsed?.body || '';
    const kind = KINDS.includes(parsed?.fm?.kind) ? parsed?.fm?.kind : '';
    const warn = causeWarning(id, kind, body);
    const openTodos = body.split(/\r?\n/).filter(l => OPEN_TODO.test(l)).length;
    if (refuseOpenTodos && !force && openTodos) return { ok: false, reason: 'todos', todos: openTodos };
    const prev = branch || curOwner;
    const next = markDoneContent(raw, /** @type {string} */ (evidence), prev);
    const doneDir = dirname(dest);
    mkdirSync(doneDir, { recursive: true });
    const tmp = join(doneDir, `.tmp-${process.pid}-${randomUUID()}`);
    writeFileSync(tmp, next);
    try { linkSync(tmp, dest); }
    catch (e) { if (/** @type {{ code?: string } | undefined} */ (e)?.code === 'EEXIST') return { ok: false, reason: 'exists' }; throw e; }
    finally { try { unlinkSync(tmp); } catch {} }
    try { unlinkSync(src); }
    catch (e) { if (/** @type {{ code?: string } | undefined} */ (e)?.code !== 'ENOENT') { try { unlinkSync(dest); } catch {} throw e; } }
    rmSync(claimPath(proj, id), { force: true });
    return { ok: true, dest, warn, branch: prev, openTodos };
  }, { failOpenSetup: failOpenLockSetup });
}
/** @param {string} id @param {string} kind @param {string} [body] */
export const causeWarning = (id, kind, body = '') => {
  if (kind !== 'fix') return '';
  const miss = [/^Cause:[ \t]*\S/m.test(body) ? '' : 'Cause:', /^catchable:[ \t]*(yes|no)\b/m.test(body) ? '' : 'catchable: yes|no'].filter(Boolean);
  return miss.length ? `warn: ${id} is kind fix and closes without ${miss.join(' and ')}` : '';
};
/** @param {{ body?: string }} item */
export const parentOf = item => {
  for (const l of headerLines(item.body || '')) {
    if (/^Todo:/.test(l)) return null;
    const m = l.match(/^Parent:[ \t]*(\S+)/);
    if (m) return m[1];
  }
  return null;
};
/** @param {string} proj @param {string} id @param {string} [bank] @returns {string[]} ids named by Parent: above id, across open and done records */
export function parentAncestors(proj, id, bank = BANK) {
  const out = [];
  const seen = new Set([id]);
  let cur = id;
  while (cur) {
    const rec = resolveItemFile(proj, cur, bank);
    const p = rec ? load(rec.file) : null;
    const parent = p ? parentOf(p) : null;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    out.push(parent);
    cur = parent;
  }
  return out;
}
/** @param {string} proj @param {string} [bank] */
export function parentRecords(proj, bank = BANK) {
  const dir = bdir(proj, bank);
  if (!existsSync(dir)) return [];
  const open = readdirSync(dir).filter(f => f.endsWith('.md') && f !== 'README.md').sort().map(f => ({ id: f.slice(0, -3), file: join(dir, f), done: false }));
  const done = doneNames(join(dir, 'done')).sort((a, b) => a[0].localeCompare(b[0])).map(m => ({ id: m[1], file: join(dir, 'done', m[0]), done: true }));
  return [...done, ...open].map(record => {
    const raw = readFileSync(record.file, 'utf8'), parsed = parse(raw);
    return { ...record, raw, parent: parentOf(parsed), color: colorOf(parsed.fm) };
  });
}

/**
 * Plans missing parent colors in one project without writing. An active group is an open parent or one with open children.
 * Errors: active groups sharing a color (only those involving target when set), a missing parent, an exhausted palette.
 * @param {string} proj @param {string | null} [target] plan and check only this parent @param {string} [bank]
 * @returns {{ assignments: { id: string, file: string, color: string }[], errors: string[] }}
 */
export function planParentColors(proj, target = null, bank = BANK) {
  const records = parentRecords(proj, bank), byId = new Map(records.map(record => [record.id, record]));
  const parentIds = new Set(records.map(r => r.parent).filter(r => r !== null));
  const active = new Set(records.filter(r => !r.done).map(r => r.parent).filter(r => r !== null));
  for (const id of parentIds) if (byId.get(id)?.done === false) active.add(id);
  if (target) active.add(target);
  /** @type {Map<string, string[]>} */
  const byColor = new Map();
  for (const id of [...active].sort()) {
    const color = byId.get(id)?.color;
    if (color) byColor.set(color, [...byColor.get(color) || [], id]);
  }
  const errors = [...byColor].filter(([, ids]) => ids.length > 1 && (!target || ids.includes(target)))
    .map(([color, ids]) => `parent color conflict in ${proj}: ${color} is used by active groups ${ids.join(', ')}; keep it on one and clear color: on the others, then rerun`);
  const parents = target ? [target] : [...parentIds].sort((a, b) => Number(active.has(b)) - Number(active.has(a)) || a.localeCompare(b));
  const used = new Set(byColor.keys());
  const assignments = [];
  for (const id of parents) {
    const parent = byId.get(id);
    if (!parent) { errors.push(`parent ${id} not found in ${proj}`); continue; }
    const uncolored = records.filter(r => r.id === id && !r.color);
    if (!uncolored.length) continue;
    const color = parent.color || (active.has(id) ? COLORS.find(c => !used.has(c)) : COLORS[0]);
    if (!color) { errors.push(`parent color palette exhausted in ${proj}`); break; }
    for (const record of uncolored) assignments.push({ id, file: record.file, color });
    if (active.has(id)) used.add(color);
  }
  return { assignments, errors };
}
/** Writes planned colors; a parent colored since planning keeps its color, one closed since planning gets it on its done record. @param {string} proj @param {{ id: string, file: string, color: string }[]} assignments @param {string} [bank] */
export function writeParentColors(proj, assignments, bank = BANK) {
  for (const assignment of assignments) withItemLock(proj, assignment.id, () => {
    const file = existsSync(assignment.file) ? assignment.file : resolveItemFile(proj, assignment.id, bank)?.file;
    if (!file) return;
    const raw = readFileSync(file, 'utf8');
    if (!colorOf(parse(raw).fm)) writeAtomic(file, setFm(raw, { color: assignment.color }));
  }, { bank });
}
/** @param {string} proj @param {string | null} [target] @param {string} [bank] */
export function assignParentColors(proj, target = null, bank = BANK) {
  const { assignments, errors } = planParentColors(proj, target, bank);
  if (errors.length) throw new Error(errors.join('; '));
  writeParentColors(proj, assignments, bank);
  return assignments;
}

/** @param {string} proj @param {string} id @returns {string[]} ids of open items whose Parent: names id */
export const openChildren = (proj, id) => items(proj, { states: false }).filter(it => it.id !== id && it.parent === id).map(it => it.id).sort();
/** @param {string} proj @param {string} b */
export const claimedItem = (proj, b) => {
  if (!b || b === '?' || b === 'HEAD') return null;
  const id = claimedBy(proj, b);
  if (!id) return null;
  const body = load(itemPath(proj, id))?.body || '';
  return { id, title: body.split('\n').find(l => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || id, intent: intentOf(body) };
};
/** @param {string} proj @param {string} id */
export const itemIntent = (proj, id) => {
  let p = isOpen(proj, id) ? load(itemPath(proj, id)) : null;
  if (!p) {
    const d = join(bdir(proj), 'done');
    const n = doneNames(d).filter(m => m[1] === id).map(m => m[0]).sort().pop();
    p = n ? load(join(d, n)) : null;
  }
  return p ? intentOf(p.body) : '';
};
/** @param {string} rel */
export const backlogOf = rel => {
  const m = rel.match(/^work\/([^/]+)\/backlog\//);
  return m ? { proj: m[1], done: /^work\/[^/]+\/backlog\/done\//.test(rel) } : null;
};
/** @param {string} rel */
export const backlogItemOf = rel => {
  const m = rel.match(/^work\/([^/]+)\/backlog\/(?:(done)\/)?([^/]+\.md)$/);
  if (!m) return null;
  const [, proj, done, file] = m;
  if (done) return DONE_NAME.test(file) ? { proj, done: true } : null;
  return file !== 'README.md' ? { proj, done: false } : null;
};
/** @param {string} rel */
export const doneDateOf = rel => {
  const m = rel.match(/^work\/[^/]+\/backlog\/done\/([^/]+\.md)$/)?.[1].match(DONE_NAME);
  return m ? `${m[2]}-${m[3]}-${m[4]}` : '';
};
export const ID_MAX = 60;
/** @param {string} t @param {number} [max] */
export const slug = (t, max = ID_MAX) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, max).replace(/^-|-$/g, '');
export const KINDS = ['fix', 'feat', 'chore', 'decision'];
export const ITEM_ID = '[a-z0-9][a-z0-9-]*';
/** @param {string} id */
export const okId = id => new RegExp(`^${ITEM_ID}$`).test(id);
/** @param {string} id */
export const okNewId = id => id.length <= ID_MAX && okId(id);
export const KEY_PREFIX_RE = /^[A-Z]{2,6}$/;
export const ITEM_KEY_RE = /^([A-Za-z]{2,6})-(\d+)$/;
/** @param {string} proj */
function overviewKeyPrefix(proj) {
  const text = load2(overviewPath(proj));
  if (!text) return null;
  const ls = text.split(/\r?\n/), b = sectionBounds(ls, 'Aliases');
  if (!b) return null;
  for (const l of ls.slice(b.start + 1, b.end)) {
    const m = l.trim().match(/^(?:-\s+)?Key prefix:\s*(\S+)/i);
    if (m) return m[1].trim();
  }
  return null;
}
/** @param {string} proj */
export function projectKeyPrefix(proj) {
  const ov = overviewKeyPrefix(proj);
  if (ov !== null) {
    if (!KEY_PREFIX_RE.test(ov)) return { ok: false, error: `bank: backlog: invalid Key prefix '${ov}' in ${overviewPath(proj)}; must be 2-6 uppercase letters` };
    return { ok: true, prefix: ov };
  }
  const derived = proj.split('-').filter(Boolean).map(w => w[0]).join('').toUpperCase();
  if (!KEY_PREFIX_RE.test(derived)) {
    return { ok: false, error: `bank: backlog: cannot derive 2-6 letter key prefix from '${proj}'; set 'Key prefix: <PREFIX>' under ## Aliases in ${overviewPath(proj)}` };
  }
  return { ok: true, prefix: derived };
}
/** @param {string} proj */
export function nextKeyNum(proj) {
  const d = bdir(proj);
  let max = 0;
  /** @param {string} file */
  const scanKey = file => {
    const k = load(file)?.fm?.key;
    const m = typeof k === 'string' ? k.trim().match(ITEM_KEY_RE) : null;
    if (m) max = Math.max(max, Number(m[2]));
  };
  if (existsSync(d)) {
    for (const f of readdirSync(d)) {
      if (f.endsWith('.md') && f !== 'README.md' && !isDir(join(d, f))) scanKey(join(d, f));
    }
    const dd = join(d, 'done');
    for (const m of doneNames(dd)) scanKey(join(dd, m[0]));
  }
  const kp = projectKeyPrefix(proj);
  const ledgerKeyRe = kp.ok ? new RegExp(`^${kp.prefix}-(\\d+)(?:-|$)`, 'i') : null;
  const ledgerDir = join(dirname(d), 'ledger');
  if (existsSync(ledgerDir)) {
    for (const f of readdirSync(ledgerDir)) {
      if (!f.endsWith('.jsonl')) continue;
      for (const line of (load2(join(ledgerDir, f)) || '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.action !== 'backlog:add' && row?.action !== 'backlog:drop') continue;
        const metaKey = typeof row.meta?.key === 'string' ? row.meta.key.trim().match(ITEM_KEY_RE) : null;
        if (metaKey) max = Math.max(max, Number(metaKey[2]));
        if (ledgerKeyRe && typeof row.item === 'string') {
          const itemKey = row.item.trim().match(ledgerKeyRe);
          if (itemKey) max = Math.max(max, Number(itemKey[1]));
        }
      }
    }
  }
  return max + 1;
}
/** @param {string} proj @param {string} ref @param {string} [bank] */
export function resolveItemId(proj, ref, bank = BANK) {
  if (okId(ref) && existsSync(itemPath(proj, ref, bank))) return ref;
  const raw = String(ref || '').trim();
  if (!ITEM_KEY_RE.test(raw)) return null;
  const want = raw.toUpperCase(), d = bdir(proj, bank);
  if (!existsSync(d)) return null;
  for (const f of readdirSync(d).sort()) {
    if (!f.endsWith('.md') || f === 'README.md' || isDir(join(d, f))) continue;
    const k = load(join(d, f))?.fm?.key;
    if (typeof k === 'string' && k.trim().toUpperCase() === want) return f.slice(0, -3);
  }
  return null;
}
/** @param {string} proj @param {string} name @param {string} [bank] */
export function itemForName(proj, name, bank = BANK) {
  const raw = String(name || '').trim();
  if (!proj || !raw) return '';
  const d = bdir(proj, bank);
  if (!existsSync(d)) return '';
  const low = raw.toLowerCase();
  const prefix = `${low}-`;
  /** @type {Set<string>} */
  const matches = new Set();
  const resolved = resolveItemId(proj, raw, bank);
  if (resolved) matches.add(resolved);
  /** @param {string} id */
  const check = id => {
    const l = id.toLowerCase();
    if (l === low || l.startsWith(prefix)) matches.add(id);
  };
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.md') || f === 'README.md' || isDir(join(d, f))) continue;
    check(f.slice(0, -3));
  }
  for (const m of doneNames(join(d, 'done'))) check(m[1]);
  return matches.size === 1 ? [...matches][0] : '';
}
/** @param {string} proj @param {{ status?: string, intent?: string, waitsOn?: string }} [opts] @param {((id: string) => boolean) | null} [isDone] */
export function deriveLane(proj, { status = '', intent = '', waitsOn = '' } = {}, isDone = null) {
  if (DISPATCHER_LANES.has(status)) return status;
  if (!String(intent || '').trim()) return 'triage';
  const w = String(waitsOn || '').trim();
  if (!w) return 'ready';
  const resolved = ITEM_KEY_RE.test(w) ? resolveItemFile(proj, w) : null;
  const wid = resolved ? resolved.id : w;
  if (okId(wid) && !isOpen(proj, wid) && (isDone || doneChecker(proj))(wid)) return 'ready';
  return 'todo';
}
/** @param {string} line */
const commentMs = line => {
  const m = line.match(/^- (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) /);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN;
};
/** @param {Record<string, unknown> | null | undefined} fm @param {string} body */
export const lastChangeMs = (fm, body) => {
  const stamps = [];
  const t = Date.parse(typeof fm?.touched === 'string' ? fm.touched : '');
  if (!Number.isNaN(t)) stamps.push(t);
  for (const c of commentsOf(body)) {
    const cm = commentMs(c);
    if (!Number.isNaN(cm)) stamps.push(cm);
  }
  const d = String(fm?.created || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (d) stamps.push(new Date(+d[1], +d[2] - 1, +d[3]).getTime());
  return stamps.length ? Math.max(...stamps) : NaN;
};
/** @param {Record<string, unknown> | null | undefined} fm @param {string} body @param {number} [now] */
export const idleDays = (fm, body, now = Date.now()) => {
  const ms = lastChangeMs(fm, body);
  return Number.isNaN(ms) ? null : Math.max(0, Math.floor((now - ms) / DAY_MS));
};
/** @param {number | null | undefined} days @param {number[]} [tiers] */
export const idleTier = (days, tiers = [cfg('idle.amber_days'), cfg('idle.orange_days'), cfg('idle.red_days')]) => {
  if (days == null || days < tiers[0]) return '';
  return days >= tiers[2] ? 'red' : days >= tiers[1] ? 'orange' : 'amber';
};
/** @param {string} body @param {string} id */
export const titleOf = (body, id) => body.split('\n').find(l => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || id;
/** @param {string} proj @param {{ states?: boolean }} [opts] @returns {BacklogItem[]} */
export function items(proj, { states = true } = {}) {
  const d = bdir(proj);
  if (!existsSync(d)) return [];
  /** @type {Record<string, SyncCacheEntry>} */
  const cache = states ? readSyncCache(BANK) : {};
  /** @type {Map<string, WorktreeInfo[] | null>} */
  const wts = new Map();
  const fs = readdirSync(d);
  const open = fs.filter(x => x.endsWith('.md') && x !== 'README.md' && !isDir(join(d, x)));
  return open.map(f => {
    const id = f.slice(0, -3), p = load(join(d, f));
    const title = titleOf(p?.body || '', id);
    const lines = (p?.body || '').split(/\r?\n/);
    const todos = /** @type {RegExpMatchArray[]} */ (lines.map(l => l.match(OPEN_TODO)).filter(Boolean)).map(m => m[1]);
    const todoDone = lines.filter(l => DONE_TODO.test(l)).length;
    const todoTotal = todos.length + todoDone;
    const owner = fs.includes(`${id}.claim`) ? (ownerOf(proj, id) || '?') : '';
    const body = p?.body || '';
    const link = fs.includes(`${id}.claim`) ? linkOf(proj, id) : null;
    const key = typeof p?.fm?.key === 'string' ? p.fm.key.trim() : '';
    const kind = KINDS.includes(p?.fm?.kind) ? p?.fm?.kind : '';
    const status = STATUSES.includes(p?.fm?.status) ? p?.fm?.status : '';
    const assignee = typeof p?.fm?.assignee === 'string' ? p.fm.assignee.trim() : '';
    const waitsOn = typeof p?.fm?.['waits-on'] === 'string' ? p.fm['waits-on'].trim() : '';
    const dispatch = typeof p?.fm?.dispatch === 'string' ? p.fm.dispatch.trim() : '';
    const idle = idleDays(p?.fm, body);
    const item = { id, ...(key ? { key } : {}), title, todos, todoDone, todoTotal, owner, intent: intentOf(body), parent: parentOf({ body }), color: colorOf(p?.fm), tags: tagsOf(p?.fm), changedMs: Number.isNaN(lastChangeMs(p?.fm, body)) ? null : lastChangeMs(p?.fm, body), body, kind, status, assignee, waitsOn, dispatch, idle, idleTier: idleTier(idle), checkout: link?.checkout || '', linked: link?.linked || '' };
    if (!states) return item;
    const ce = link ? cache[syncKey(proj, id)] : undefined;
    if (link?.checkout && !wts.has(link.checkout)) wts.set(link.checkout, worktrees(link.checkout));
    const st = itemState(item, link, ce, link?.checkout ? wts.get(link.checkout) : null);
    return { ...item, state: st.state, reason: st.reason || '', flags: st.flags, drift: st.drift || '', pr: ce?.pr ?? null, cachedAt: ce?.at || '' };
  });
}
const STATUS_ORDER = ['review', 'running', 'blocked', 'ready', 'todo', 'triage'];
const STATE_ORDER = ['in review', 'in worktree', 'idle'];
/** @param {{ status?: string, state?: string }} x */
const statusRank = x => {
  const i = STATUS_ORDER.indexOf(x.status ?? '');
  if (i >= 0) return i;
  const j = STATE_ORDER.indexOf(x.state ?? '');
  return STATUS_ORDER.length + (j < 0 ? STATE_ORDER.length : j);
};
/** @param {{ id: string, status?: string, state?: string }} x @param {{ id: string, status?: string, state?: string }} y */
export const byTaken = (x, y) => statusRank(x) - statusRank(y) || x.id.localeCompare(y.id);
/** @param {Partial<BacklogItem> & { id: string, title: string }} x */
export const itemLine = x => {
  const showTitle = !x.key && slug(x.title) !== x.id;
  const tokens = [
    x.kind ? `[${x.kind}]` : '',
    x.status ? `[${x.status}]` : '',
    x.waitsOn ? `[waits-on: ${clip(x.waitsOn, 30)}]` : '',
    x.drift ? `[drift: ${clip(x.drift, 40)}]` : '',
    ...(x.flags || []).map(f => `[${f}]`),
    x.assignee ? `@${clip(x.assignee, 24)}` : '',
    x.owner ? clip(x.owner, 40) : '',
    typeof x.pr === 'number' ? `PR ${x.pr}` : '',
    x.idleTier ? `[idle ${x.idle}d]` : '',
  ].filter(Boolean);
  const tags = tokens.map(t => ` ${t}`).join('');
  if (x.key) {
    const head = `- ${x.key}`;
    return `${head} ${clip(x.title || x.id, Math.max(10, 110 - head.length - 1 - tags.length))}${tags}`;
  }
  const head = `- ${x.id}`;
  return head + (showTitle ? `: ${clip(x.title, Math.max(10, 110 - head.length - 2 - tags.length))}` : '') + tags;
};
const UNCLAIMED_STATUSES = new Set(['triage', 'todo', 'ready']);
/** @param {string} status @param {string} state @param {string} reason @param {boolean} done @param {{ wt?: WorktreeInfo | null, prState?: string | null, hasCheckout?: boolean }} [opts] */
function driftReason(status, state, reason, done, { wt = null, prState = null, hasCheckout = false } = {}) {
  if (done) return status && status !== 'done' ? 'done' : '';
  if (status === 'done') return 'not in done/';
  if (status === 'running') {
    if (wt) return '';
    if (state === 'open') return 'no worktree';
    if (state === 'idle') return reason;
    return hasCheckout ? 'worktree missing' : 'checkout missing';
  }
  if (status === 'review' || status === 'blocked') {
    if (state === 'idle') return reason;
    return prState === 'CLOSED' ? 'closed PR' : '';
  }
  if (UNCLAIMED_STATUSES.has(status)) {
    if (state === 'open') return '';
    return state === 'idle' ? reason : state === 'in worktree' ? 'in worktree' : 'open PR';
  }
  if (state === 'open') return '';
  return state === 'idle' ? reason : state;
}
/** @param {{ status?: string, done?: boolean, [key: string]: unknown }} item @param {BacklogLink | null} link @param {SyncCacheEntry | null | undefined} cacheEntry @param {WorktreeInfo[] | null | undefined} worktrees */
export const itemState = (item, link, cacheEntry, worktrees) => {
  const ce = link ? cacheEntry : null;
  const flags = [];
  if (ce?.ghOk === false) { const t = Date.parse(ce.at ?? ''); flags.push(`gh as of ${Number.isNaN(t) ? 'unknown' : ageText(Date.now() - t)}`); }
  const mergedWithTodos = ce?.prState === 'MERGED' && typeof ce.openTodos === 'number';
  if (mergedWithTodos) {
    const count = Array.isArray(item.todos) ? item.todos.length : ce.openTodos;
    flags.push(`PR ${ce.pr} merged, ${count} open todo${count === 1 ? '' : 's'}`);
  }
  let state = 'open', reason = '';
  const hasCheckout = Boolean(link?.checkout && worktrees !== null);
  const wt = link ? worktrees?.find(w => !w.main && w.branch === link.branch) || null : null;
  if (item.done) state = 'done';
  else if (link) {
    if (ce?.prState === 'OPEN') state = 'in review';
    else if (mergedWithTodos) state = 'merged';
    else if (wt) { state = 'in worktree'; reason = ageText(Date.now() - wt.commitMs); }
    else {
      state = 'idle';
      reason = !hasCheckout ? 'checkout missing'
        : ce?.prState === 'CLOSED' ? 'closed PR'
        : ce && ce.pr === null && ce.base ? `PR into ${ce.base}, not default`
        : ce?.prState === 'MERGED' ? 'landing PR merged before link time'
        : 'worktree missing';
    }
  }
  const drift = driftReason(item.status || '', state, reason, !!item.done, { wt, prState: ce?.prState || null, hasCheckout });
  return reason ? { state, reason, flags, drift } : { state, flags, drift };
};
