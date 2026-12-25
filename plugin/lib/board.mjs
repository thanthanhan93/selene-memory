import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { BANK } from '../../bin/infra/roots.mjs';
import { cfg } from '../../bin/infra/config.mjs';
import { okId } from '../../bin/entity/backlog.mjs';
import { readGroups } from '../../bin/entity/group-memory.mjs';
import { invalid } from './clip.mjs';
import { doneRecords } from './done-index.mjs';
import { projectFamilies } from './families.mjs';
import { bankFingerprint } from './rev.mjs';
import { backlogProjects, readTickets } from './tickets.mjs';

export const LANES = ['triage', 'todo', 'ready', 'running', 'review', 'blocked'];
export const SCHEMA = 2;
/** Scope of the projects that belong to no group. */
export const UNGROUPED = 'g:-';
const SCOPE = /^(g|r):[\w.-]+$/;
const MAX_QUERY = 200;
const MAX_DONE_MORE = 1000;

/** @param {unknown} input @returns {{ rev: string, scope: string, parent: string, q: string, doneMore: number }} */
export function boardArgs(input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const text = (/** @type {string} */ name, /** @type {(v: string) => boolean} */ ok) => {
    const v = a[name] ?? '';
    if (typeof v !== 'string' || !ok(v)) throw invalid(`board: bad ${name}`);
    return v;
  };
  const doneMore = a.doneMore ?? 0;
  if (!Number.isInteger(doneMore) || /** @type {number} */ (doneMore) < 0 || /** @type {number} */ (doneMore) > MAX_DONE_MORE) throw invalid('board: bad doneMore');
  return {
    rev: text('rev', v => v.length <= 64),
    scope: text('scope', v => v === '' || SCOPE.test(v)),
    parent: text('parent', v => v === '' || okId(v)),
    q: text('q', v => v.length <= MAX_QUERY),
    doneMore: /** @type {number} */ (doneMore),
  };
}

/** @param {string} project @param {{ name: string, repos: string[] }[]} groups */
const groupOf = (project, groups) => groups.find(g => g.repos.some(r => basename(r) === project))?.name ?? '';

/** @param {string} scope @param {string[]} projects @param {(p: string) => string} groupName */
function inScope(scope, projects, groupName) {
  if (scope.startsWith('g:')) return projects.filter(p => groupName(p) === (scope === UNGROUPED ? '' : scope.slice(2)));
  if (scope.startsWith('r:')) return projects.filter(p => p === scope.slice(2));
  return projects;
}

/** @template T @param {T} obj @param {string[]} keys */
const without = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

/** @param {string} text @param {string} q */
const has = (text, q) => !q || text.includes(q.toLowerCase());

/** @param {string[]} projects @param {{ project: string }[]} cards */
const countBy = (projects, cards) => projects.map(name => ({ name, count: cards.filter(c => c.project === name).length }));

/** Groups of the picker with the open tickets each repo holds under the current search and parent filter. */
function pickerOf(/** @type {{ name: string }[]} */ groups, /** @type {string[]} */ known, /** @type {{ project: string }[]} */ cards, /** @type {(p: string) => string} */ groupName) {
  const entry = (/** @type {string} */ name) => {
    const projects = countBy(known.filter(p => groupName(p) === name), cards)
      .filter(p => p.count).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { name, count: projects.reduce((n, p) => n + p.count, 0), projects };
  };
  const loose = known.some(p => groupName(p) === '') ? [entry('')] : [];
  return [...groups.map(g => entry(g.name)), ...loose];
}

/** @typedef {ReturnType<typeof projectFamilies>} Families */

/** @param {import('./done-index.mjs').DoneRecord} d @param {Families} fam */
function doneItem(d, fam) {
  return { project: d.project, id: d.id, key: d.key, title: d.title, kind: d.kind, date: d.date, pr: d.pr, prState: d.prState, parent: fam.resolve(d.parent)?.id ?? d.parent, parentLabel: d.parent ? (fam.resolve(d.parent)?.key ?? d.parent) : '', ...fam.familyOf(d.id, d.parent, '') };
}

/** @param {{ name: string, projects: string[] }[]} sections @param {string} q @param {number} shown @param {(project: string) => Families} families @param {string} parent */
function doneSections(sections, q, shown, families, parent) {
  return sections.map(s => {
    const all = s.projects.flatMap(project => doneRecords(project).map(d => doneItem(d, families(project))))
      .filter(d => !parent || d.id === parent || d.parent === parent)
      .filter(d => has([d.key, d.id, d.title, d.project, s.name].join('\n').toLowerCase(), q))
      .sort((x, y) => y.date.localeCompare(x.date) || x.id.localeCompare(y.id));
    return { group: s.name, total: all.length, items: all.slice(0, shown) };
  });
}

/** @param {{ scope: string, parent: string, q: string, doneMore: number }} args */
export function boardView({ scope, parent, q, doneMore }) {
  const groups = readGroups(BANK), known = backlogProjects();
  const groupName = (/** @type {string} */ p) => groupOf(p, groups);
  const open = readTickets();
  /** @type {Map<string, ReturnType<typeof projectFamilies>>} */
  const famCache = new Map();
  const families = (/** @type {string} */ project) => { if (!famCache.has(project)) famCache.set(project, projectFamilies(project, open)); return /** @type {ReturnType<typeof projectFamilies>} */ (famCache.get(project)); };
  const matching = open
    .filter(t => !parent || t.id === parent || families(t.project).resolve(t.parent || '')?.id === parent)
    .filter(t => has(`${t.haystack}\n${groupName(t.project)}`, q));
  const projects = new Set(inScope(scope, known, groupName));
  const cards = matching.filter(t => projects.has(t.project)).sort((x, y) => (y.changedMs ?? 0) - (x.changedMs ?? 0)).map(t => {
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

/** The tab's answer to `board`: `{ unchanged: true }` while nothing the board reads moved, else the view with its new `rev`. */
export function board(/** @type {unknown} */ input) {
  const args = boardArgs(input);
  const rev = createHash('sha1').update(bankFingerprint()).update(JSON.stringify([args.scope, args.parent, args.q, args.doneMore])).digest('hex').slice(0, 16);
  if (args.rev === rev) return { unchanged: true };
  return { rev, ...boardView(args) };
}
