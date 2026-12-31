import { existsSync } from 'node:fs';
import { bankDir } from '../../bin/infra/roots.ts';
import { projectList } from '../../bin/entity/project.ts';
import { bdir, deriveLane, doneChecker, items } from '../../bin/entity/backlog.ts';
import { readSyncCache, syncKey } from '../../bin/entity/cache.ts';
import { mask } from './mask.ts';
import type { Lane } from '../protocol.ts';

const OWNER_WAIT = /^(owner|user)\b(?! moved)/i;

export interface OpenTicket {
  project: string;
  id: string;
  key: string;
  title: string;
  kind: string;
  lane: Lane;
  assignee: string;
  waitsOn: string;
  ownerWait: boolean;
  parent: string | null;
  color: string;
  tags: string[];
  todoDone: number;
  todoTotal: number;
  changedMs: number | null;
  idle: number | null;
  idleTier: string;
  pr: number | null;
  prState: string | null;
  haystack: string;
}

export const backlogProjects = (): string[] => projectList(bankDir()).filter(p => existsSync(bdir(p)));

export function readTickets(): OpenTicket[] {
  const cache = readSyncCache(bankDir()) as Record<string, { pr?: number | null; prState?: string | null }>;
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
        lane: deriveLane(project, { status: it.status, intent: it.intent, waitsOn: it.waitsOn }, isDone) as Lane,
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
