import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { bankDir, inRoot } from '../../bin/infra/roots.ts';
import { load2, mds, safePath } from '../../bin/infra/fs.ts';
import { parse } from '../../bin/infra/frontmatter.ts';
import { isProjectName } from '../../bin/entity/project.ts';
import { KINDS, colorOf, commentsOf, deriveLane, doneChecker, donePr, intentOf, itemPath, listDoneIn, notesOf, okId, parentOf, parseComment, titleOf, todoItems } from '../../bin/entity/backlog.ts';
import { LOG_NAME_HEAD_RE } from '../../bin/entity/log.ts';
import { readSyncCache, syncKey } from '../../bin/entity/cache.ts';
import { cfg } from '../../bin/infra/config.ts';
import { invalid, maskedClip } from './clip.ts';
import { mask } from './mask.ts';
import { projectFamilies } from './families.ts';
import { groupOfProject } from './groups.ts';
import { readTickets } from './tickets.ts';
import type { Lane, LogResponse, TicketKid, TicketLogRef, TicketParent, TicketResponse } from '../protocol.ts';

const LOG_FILE = /^(archive\/)?[\w.-]+\.md$/;

function ticketArgs(input: unknown): { project: string; id: string } {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const { project, id } = a;
  if (typeof project !== 'string' || !isProjectName(project) || typeof id !== 'string' || !okId(id)) throw invalid('ticket: bad project or id');
  return { project, id };
}

const logDir = (project: string): string => `${bankDir()}/work/${project}/log`;

function logsOf(project: string, key: string): TicketLogRef[] {
  const want = `${key.toLowerCase()}-`;
  const named = (prefix: string, dir: string): string[] => mds(dir).filter(f => LOG_NAME_HEAD_RE.test(f) && f.replace(LOG_NAME_HEAD_RE, '').toLowerCase().startsWith(want)).map(f => `${prefix}${f}`);
  return [...named('', logDir(project)), ...named('archive/', `${logDir(project)}/archive`)]
    .sort((a, b) => basename(b).localeCompare(basename(a)))
    .map(name => ({ name, label: basename(name).replace(/\.md$/, '') }));
}

function readRecord(project: string, id: string): { done: boolean; date: string; text: string } {
  const open = itemPath(project, id);
  if (existsSync(open)) return { done: false, date: '', text: load2(open) };
  const hit = listDoneIn(bankDir(), project).find(d => d.id === id);
  if (hit) return { done: true, date: hit.date, text: hit.text };
  throw invalid(`ticket: no ticket ${id} in ${project}`);
}

function relatives(project: string, id: string, parentRef: string): { parent: TicketParent | null; kids: TicketKid[]; family: string; familyColor: string } {
  const fam = projectFamilies(project, readTickets());
  const up = fam.resolve(parentRef);
  return {
    parent: up ? { id: up.id, key: up.key, title: up.title, done: up.done } : null,
    kids: fam.kidsOf(id).map(k => ({ id: k.id, key: k.key, title: k.title, done: k.done })),
    ...fam.familyOf(id, parentRef, ''),
  };
}

export function ticket(input: unknown): TicketResponse {
  const { project, id } = ticketArgs(input);
  const rec = readRecord(project, id);
  const { fm, body = '' } = parse(rec.text);
  const key = typeof fm?.key === 'string' && fm.key.trim() ? fm.key.trim() : id;
  const text = (v: unknown): string => mask(typeof v === 'string' ? v.trim() : '');
  const notes = maskedClip(notesOf(body));
  const parentRef = parentOf({ body }) ?? '';
  const sync = (readSyncCache(bankDir()) as Record<string, { pr?: number | null; prState?: string | null }>)[syncKey(project, id)];
  const kind = String(fm?.kind ?? '');
  const waitsOn = text(fm?.['waits-on']);
  return {
    project, id, key, group: groupOfProject(project),
    title: mask(titleOf(body, id)),
    kind: KINDS.includes(kind) ? kind : '',
    done: rec.done,
    doneDate: rec.date,
    lane: rec.done ? 'done' : deriveLane(project, { status: String(fm?.status ?? ''), intent: intentOf(body), waitsOn }, doneChecker(project)) as Lane,
    assignee: text(fm?.assignee),
    created: String(fm?.created ?? ''),
    waitsOn,
    intent: mask(intentOf(body)),
    pr: rec.done ? donePr(rec.text) ?? sync?.pr ?? null : sync?.pr ?? null,
    prState: sync?.prState ?? null,
    color: colorOf(fm),
    todos: todoItems(body).map(t => ({ on: t.done, text: mask(t.text) })),
    comments: commentsOf(body).map(parseComment).filter((c): c is NonNullable<ReturnType<typeof parseComment>> => c !== null).map(c => ({ d: c.date, h: c.time, w: mask(c.author), t: mask(c.text) })),
    notes: notes.text,
    truncated: notes.truncated,
    logs: logsOf(project, key),
    ...relatives(project, id, parentRef),
  };
}

export function log(input: unknown): LogResponse {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const { project, name } = a;
  if (typeof project !== 'string' || !isProjectName(project) || typeof name !== 'string' || !LOG_FILE.test(name)) throw invalid('log: bad project or name');
  const full = safePath(logDir(project), name);
  if (!full || !inRoot(logDir(project), full)) throw invalid('log: no such log');
  const clipped = maskedClip(parse(load2(full)).body, cfg('plugin.text_max_bytes'));
  return { project, name, text: clipped.text, truncated: clipped.truncated };
}
