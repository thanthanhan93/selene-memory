import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { BANK } from '../../bin/infra/roots.mjs';
import { cfg } from '../../bin/infra/config.mjs';
import { parse } from '../../bin/infra/frontmatter.mjs';
import { KINDS, donePr, listDoneIn, okId, titleOf } from '../../bin/entity/backlog.mjs';
import { readGroups } from '../../bin/entity/group-memory.mjs';
import { mask } from './mask.mjs';
import { bankFingerprint } from './rev.mjs';
import { backlogProjects, readTickets } from './tickets.mjs';

export const LANES = ['triage', 'todo', 'ready', 'running', 'review', 'blocked'];
const SCOPE = /^(g|r):[\w.-]+$/;
const MAX_QUERY = 200;
const MAX_DONE_MORE = 1000;

/** @param {string} message */
const invalid = message => Object.assign(new Error(message), { code: 'invalid_params' });

/** @param {unknown} input @returns {{ rev: string, scope: string, parent: string, q: string, doneMore: number }} */
export function boardArgs(input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const text = (name, ok) => {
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
  if (scope.startsWith('g:')) return projects.filter(p => groupName(p) === scope.slice(2));
  if (scope.startsWith('r:')) return projects.filter(p => p === scope.slice(2));
  return projects;
}

/** @param {string[]} fields @param {string} q */
const matches = (fields, q) => !q || fields.join('\n').toLowerCase().includes(q.toLowerCase());

/** @param {string} project */
function doneRecords(project) {
  return listDoneIn(BANK, project).map(d => {
    const p = parse(d.text);
    const kind = String(p.fm?.kind ?? '');
    return {
      project,
      id: d.id,
      key: typeof p.fm?.key === 'string' && p.fm.key.trim() ? p.fm.key.trim() : d.id,
      title: mask(titleOf(p.body, d.id)),
      kind: KINDS.includes(kind) ? kind : '',
      date: d.date,
      pr: donePr(d.text),
    };
  });
}

/** @param {{ name: string, projects: string[] }[]} sections @param {string} q @param {number} shown */
function doneSections(sections, q, shown) {
  return sections.map(s => {
    const all = s.projects.flatMap(doneRecords)
      .filter(d => matches([d.key, d.id, d.title, d.project], q))
      .sort((x, y) => y.date.localeCompare(x.date) || x.id.localeCompare(y.id));
    return { group: s.name, total: all.length, items: all.slice(0, shown) };
  });
}

/** @param {{ scope: string, parent: string, q: string, doneMore: number }} args */
export function boardView({ scope, parent, q, doneMore }) {
  const groups = readGroups(BANK), known = backlogProjects();
  const groupName = (/** @type {string} */ p) => groupOf(p, groups);
  const projects = inScope(scope, known, groupName);
  const names = [...new Set([...groups.map(g => g.name), ''])];
  const cards = readTickets()
    .filter(t => projects.includes(t.project))
    .filter(t => !parent || t.id === parent || t.parent === parent)
    .filter(t => matches([t.key, t.id, t.title, t.waitsOn, t.intent, t.project], q))
    .map(t => { const card = { ...t, group: groupName(t.project) }; delete card.intent; return card; });
  const sections = names
    .map(name => ({ name, projects: projects.filter(p => groupName(p) === name) }))
    .filter(s => s.projects.length);
  return {
    pollMs: cfg('plugin.poll_ms'),
    lanes: LANES,
    groups: names.map(name => ({ name, projects: known.filter(p => groupName(p) === name) })).filter(g => g.projects.length),
    cards,
    done: doneSections(sections, q, cfg('plugin.done_slice_count') + doneMore),
  };
}

/** The tab's answer to `board`: `{ unchanged: true }` while nothing the board reads moved, else the view with its new `rev`. */
export function board(input) {
  const args = boardArgs(input);
  const rev = createHash('sha1').update(bankFingerprint()).update(JSON.stringify([args.scope, args.parent, args.q, args.doneMore])).digest('hex').slice(0, 16);
  if (args.rev === rev) return { unchanged: true };
  return { rev, ...boardView(args) };
}
