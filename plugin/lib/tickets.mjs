import { existsSync } from 'node:fs';
import { BANK } from '../../bin/infra/roots.mjs';
import { projectList } from '../../bin/entity/project.mjs';
import { bdir, deriveLane, doneChecker, items } from '../../bin/entity/backlog.mjs';
import { readSyncCache, syncKey } from '../../bin/entity/cache.mjs';
import { mask } from './mask.mjs';

const OWNER_WAIT = /^(owner|user)\b(?! moved)/i;

export const backlogProjects = () => projectList(BANK).filter(p => existsSync(bdir(p)));

/** Every open ticket of the bank as a masked card; `haystack` stays for search and is dropped before sending. */
export function readTickets() {
  const cache = /** @type {Record<string, { pr?: number | null, prState?: string | null }>} */ (readSyncCache(BANK));
  return backlogProjects().flatMap(project => {
    const isDone = doneChecker(project);
    return items(project, { states: false }).map(it => {
      const sync = cache[syncKey(project, it.id)];
      return {
        project,
        id: it.id,
        key: it.key || it.id,
        title: mask(it.title),
        kind: it.kind,
        lane: deriveLane(project, { status: it.status, intent: it.intent, waitsOn: it.waitsOn }, isDone),
        assignee: mask(it.assignee),
        waitsOn: mask(it.waitsOn),
        ownerWait: OWNER_WAIT.test(it.waitsOn),
        parent: it.parent,
        color: it.color,
        tags: it.tags.map(mask),
        todoDone: it.todoDone,
        todoTotal: it.todoTotal,
        changedMs: it.changedMs,
        idle: it.idle,
        idleTier: it.idleTier,
        pr: sync?.pr ?? null,
        prState: sync?.prState ?? null,
        haystack: [it.key, it.id, it.title, it.waitsOn, it.assignee, it.kind, project, it.intent, it.body].join('\n').toLowerCase(),
      };
    });
  });
}
