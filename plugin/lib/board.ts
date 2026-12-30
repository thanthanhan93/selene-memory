import { createHash } from 'node:crypto';
import { bankDir } from '../../bin/infra/roots.ts';
import { cfg } from '../../bin/infra/config.ts';
import { okId } from '../../bin/entity/backlog.ts';
import { readGroups } from '../../bin/entity/group-memory.ts';
import { invalid } from './clip.ts';
import { doneRecords } from './done-index.ts';
import type { DoneRecord } from './done-index.ts';
import { projectFamilies } from './families.ts';
import { groupOfProject } from './groups.ts';
import { bankFingerprint } from './rev.ts';
import { backlogProjects, readTickets } from './tickets.ts';
import type { BoardCard, BoardPickerGroup, BoardRequest, BoardResponse, BoardView, DoneItem, DoneSection, Lane } from '../protocol.ts';

export const LANES: Lane[] = ['triage', 'todo', 'ready', 'running', 'review', 'blocked'];
export const SCHEMA = 2;
export const UNGROUPED = 'g:-';
const SCOPE = /^(g|r):[\w.-]+$/;
const MAX_QUERY = 200;
const MAX_DONE_MORE = 1000;

type GroupConfig = import('../../bin/entity/group-memory.ts').GroupConfig;

interface BoardArgs {
  rev: string;
  scope: string;
  parent: string;
  q: string;
  doneMore: number;
}

export function boardArgs(input: unknown): BoardArgs {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const text = (name: string, ok: (v: string) => boolean): string => {
    const v = a[name] ?? '';
    if (typeof v !== 'string' || !ok(v)) throw invalid(`board: bad ${name}`);
    return v;
  };
  const doneMore = a.doneMore ?? 0;
  if (!Number.isInteger(doneMore) || (doneMore as number) < 0 || (doneMore as number) > MAX_DONE_MORE) throw invalid('board: bad doneMore');
  return {
    rev: text('rev', v => v.length <= 64),
    scope: text('scope', v => v === '' || SCOPE.test(v)),
    parent: text('parent', v => v === '' || okId(v)),
    q: text('q', v => v.length <= MAX_QUERY),
    doneMore: doneMore as number,
  };
}

function inScope(scope: string, projects: string[], groupName: (p: string) => string): string[] {
  if (scope.startsWith('g:')) return projects.filter(p => groupName(p) === (scope === UNGROUPED ? '' : scope.slice(2)));
  if (scope.startsWith('r:')) return projects.filter(p => p === scope.slice(2));
  return projects;
}

function without<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Omit<T, K> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !(keys as readonly string[]).includes(k))) as Omit<T, K>;
}

const has = (text: string, q: string): boolean => !q || text.includes(q.toLowerCase());

const countBy = (projects: string[], cards: { project: string }[]): { name: string; count: number }[] =>
  projects.map(name => ({ name, count: cards.filter(c => c.project === name).length }));

function pickerOf(groups: GroupConfig[], known: string[], cards: { project: string }[], groupName: (p: string) => string): BoardPickerGroup[] {
  const entry = (name: string): BoardPickerGroup => {
    const projects = countBy(known.filter(p => groupName(p) === name), cards)
      .filter(p => p.count).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { name, count: projects.reduce((n, p) => n + p.count, 0), projects };
  };
  const loose = known.some(p => groupName(p) === '') ? [entry('')] : [];
  return [...groups.map(g => entry(g.name)), ...loose];
}

type Families = ReturnType<typeof projectFamilies>;

function doneItem(d: DoneRecord, fam: Families): DoneItem {
  return { project: d.project, id: d.id, key: d.key, title: d.title, kind: d.kind, date: d.date, pr: d.pr, prState: d.prState, parent: fam.resolve(d.parent)?.id ?? d.parent, parentLabel: d.parent ? (fam.resolve(d.parent)?.key ?? d.parent) : '', ...fam.familyOf(d.id, d.parent, '') };
}

function doneSections(sections: { name: string; projects: string[] }[], q: string, shown: number, families: (project: string) => Families, parent: string): DoneSection[] {
  return sections.map(s => {
    const all = s.projects.flatMap(project => doneRecords(project).map(d => doneItem(d, families(project))))
      .filter(d => !parent || d.id === parent || d.parent === parent)
      .filter(d => has([d.key, d.id, d.title, d.project, s.name].join('\n').toLowerCase(), q))
      .sort((x, y) => y.date.localeCompare(x.date) || x.id.localeCompare(y.id));
    return { group: s.name, total: all.length, items: all.slice(0, shown) };
  });
}

export function boardView({ scope, parent, q, doneMore }: BoardArgs): Omit<BoardView, 'rev'> {
  const groups = readGroups(bankDir()), known = backlogProjects();
  const groupName = (p: string): string => groupOfProject(p, groups);
  const open = readTickets();
  const famCache = new Map<string, Families>();
  const families = (project: string): Families => { if (!famCache.has(project)) famCache.set(project, projectFamilies(project, open)); return famCache.get(project) as Families; };
  const matching = open
    .filter(t => !parent || t.id === parent || families(t.project).resolve(t.parent || '')?.id === parent)
    .filter(t => has(`${t.haystack}\n${groupName(t.project)}`, q));
  const projects = new Set(inScope(scope, known, groupName));
  const cards = matching.filter(t => projects.has(t.project)).sort((x, y) => (y.changedMs ?? 0) - (x.changedMs ?? 0)).map((t): BoardCard => {
    const fam = families(t.project), kids = fam.kidsOf(t.id), up = fam.resolve(t.parent || '');
    return {
      ...without(t, ['haystack', 'color']),
      group: groupName(t.project),
      parent: up?.id ?? t.parent ?? '',
      parentLabel: t.parent ? (up?.key || up?.title || t.parent) : '',
      ...fam.familyOf(t.id, t.parent || '', t.color),
      ...(kids.length ? { kids: kids.map(k => ({ id: k.id, key: k.key, title: k.title, done: k.done })) } : {}),
    };
  });
  const names = [...new Set([...groups.map(g => g.name), ''])];
  const sections = names
    .map(name => ({ name, projects: [...projects].filter(p => groupName(p) === name) }))
    .filter(s => s.projects.length);
  const parentRecord = parent ? open.find(t => t.id === parent) ?? known.flatMap(p => doneRecords(p)).find(d => d.id === parent) : null;
  return {
    schema: SCHEMA,
    pollMs: cfg('plugin.poll_ms'),
    lanes: LANES,
    scope,
    parent,
    parentLabel: parentRecord ? parentRecord.key || parentRecord.title : '',
    total: matching.length,
    groups: pickerOf(groups, known, matching, groupName),
    cards,
    done: doneSections(sections, q, cfg('plugin.done_slice_count') + doneMore, families, parent),
    keys: Object.fromEntries(open.map(t => [t.key, { project: t.project, id: t.id }])),
  };
}

export function board(input: unknown): BoardResponse {
  const args = boardArgs(input);
  const rev = createHash('sha1').update(bankFingerprint()).update(JSON.stringify([args.scope, args.parent, args.q, args.doneMore])).digest('hex').slice(0, 16);
  if (args.rev === rev) return { unchanged: true };
  return { rev, ...boardView(args) };
}
