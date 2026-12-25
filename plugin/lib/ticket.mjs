import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { BANK, inRoot } from '../../bin/infra/roots.mjs';
import { load2, mds, safePath } from '../../bin/infra/fs.mjs';
import { parse } from '../../bin/infra/frontmatter.mjs';
import { isProjectName } from '../../bin/entity/project.mjs';
import { KINDS, colorOf, commentsOf, deriveLane, doneChecker, donePr, intentOf, itemPath, listDoneIn, notesOf, okId, parentOf, parseComment, titleOf, todoItems } from '../../bin/entity/backlog.mjs';
import { LOG_NAME_HEAD_RE } from '../../bin/entity/log.mjs';
import { readGroups } from '../../bin/entity/group-memory.mjs';
import { readSyncCache, syncKey } from '../../bin/entity/cache.mjs';
import { cfg } from '../../bin/infra/config.mjs';
import { invalid, maskedClip } from './clip.mjs';
import { mask } from './mask.mjs';
import { projectFamilies } from './families.mjs';
import { readTickets } from './tickets.mjs';

const LOG_FILE = /^(archive\/)?[\w.-]+\.md$/;

/** @param {unknown} input @returns {{ project: string, id: string }} */
function ticketArgs(input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const { project, id } = a;
  if (typeof project !== 'string' || !isProjectName(project) || typeof id !== 'string' || !okId(id)) throw invalid('ticket: bad project or id');
  return { project, id };
}

/** @param {string} project */
const logDir = project => `${BANK}/work/${project}/log`;

/** @param {string} project @param {string} key */
function logsOf(project, key) {
  const want = `${key.toLowerCase()}-`;
  const named = (/** @type {string} */ prefix, /** @type {string} */ dir) => mds(dir).filter(f => LOG_NAME_HEAD_RE.test(f) && f.replace(LOG_NAME_HEAD_RE, '').toLowerCase().startsWith(want)).map(f => `${prefix}${f}`);
  return [...named('', logDir(project)), ...named('archive/', `${logDir(project)}/archive`)]
    .sort((a, b) => basename(b).localeCompare(basename(a)))
    .map(name => ({ name, label: basename(name).replace(/\.md$/, '') }));
}

/** @param {string} project @param {string} id */
function readRecord(project, id) {
  const open = itemPath(project, id);
  if (existsSync(open)) return { done: false, date: '', text: load2(open) };
  const hit = listDoneIn(BANK, project).find(d => d.id === id);
  if (hit) return { done: true, date: hit.date, text: hit.text };
  throw invalid(`ticket: no ticket ${id} in ${project}`);
}

/** @param {string} project @param {string} id */
function relatives(project, id, parentRef) {
  const fam = projectFamilies(project, readTickets());
  const up = fam.resolve(parentRef);
  return {
    parent: up ? { id: up.id, key: up.key, title: up.title, done: up.done } : null,
    kids: fam.kidsOf(id).map(k => ({ id: k.id, key: k.key, title: k.title, done: k.done })),
    ...fam.familyOf(id, parentRef, ''),
  };
}

/** The ticket opened in the detail pane: every part masked, long text clipped, session log names listed. */
export function ticket(/** @type {unknown} */ input) {
  const { project, id } = ticketArgs(input);
  const rec = readRecord(project, id);
  const { fm, body = '' } = parse(rec.text);
  const key = typeof fm?.key === 'string' && fm.key.trim() ? fm.key.trim() : id;
  const text = (/** @type {unknown} */ v) => mask(typeof v === 'string' ? v.trim() : '');
  const notes = maskedClip(notesOf(body));
  const parentRef = parentOf({ body }) ?? '';
  const groupName = readGroups(BANK).find(g => g.repos.some(r => basename(r) === project))?.name ?? '';
  const sync = /** @type {Record<string, { pr?: number | null, prState?: string | null }>} */ (readSyncCache(BANK))[syncKey(project, id)];
  const kind = String(fm?.kind ?? '');
  const waitsOn = text(fm?.['waits-on']);
  return {
    project, id, key, group: groupName,
    title: mask(titleOf(body, id)),
    kind: KINDS.includes(kind) ? kind : '',
    done: rec.done,
    doneDate: rec.date,
    lane: rec.done ? 'done' : deriveLane(project, { status: String(fm?.status ?? ''), intent: intentOf(body), waitsOn }, doneChecker(project)),
    assignee: text(fm?.assignee),
    created: String(fm?.created ?? ''),
    waitsOn,
    intent: mask(intentOf(body)),
    pr: rec.done ? donePr(rec.text) ?? sync?.pr ?? null : sync?.pr ?? null,
    prState: sync?.prState ?? null,
    color: colorOf(fm),
    todos: todoItems(body).map(t => ({ on: t.done, text: mask(t.text) })),
    comments: commentsOf(body).map(parseComment).filter(c => c).map(c => ({ d: c?.date, h: c?.time, w: mask(c?.author), t: mask(c?.text) })),
    notes: notes.text,
    truncated: notes.truncated,
    logs: logsOf(project, key),
    ...relatives(project, id, parentRef),
  };
}

/** One session log of a project, by the name `ticket` listed. */
export function log(/** @type {unknown} */ input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const { project, name } = a;
  if (typeof project !== 'string' || !isProjectName(project) || typeof name !== 'string' || !LOG_FILE.test(name)) throw invalid('log: bad project or name');
  const full = safePath(logDir(project), name);
  if (!full || !inRoot(logDir(project), full)) throw invalid('log: no such log');
  const clipped = maskedClip(parse(load2(full)).body, cfg('plugin.text_max_bytes'));
  return { project, name, text: clipped.text, truncated: clipped.truncated };
}
