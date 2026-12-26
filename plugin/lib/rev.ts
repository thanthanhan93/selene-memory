import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../../bin/infra/roots.ts';
import { bdir } from '../../bin/entity/backlog.ts';
import { syncCachePath } from '../../bin/entity/cache.ts';
import { groupsRoot } from '../../bin/entity/group-memory.ts';
import { learnIndexPath, learnProposalsDir } from '../../bin/entity/learn-proposals.ts';
import { backlogProjects } from './tickets.ts';

function stamp(path: string): string {
  try { const s = statSync(path); return `${path}:${s.mtimeMs}:${s.size}`; } catch { return `${path}:-`; }
}

function names(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

function stampedFiles(dir: string): string[] {
  return names(dir).filter(n => n.endsWith('.md') || n.endsWith('.claim')).map(n => stamp(join(dir, n)));
}

function projectStamps(project: string): string[] {
  const dir = bdir(project), done = join(dir, 'done');
  return [stamp(dir), ...stampedFiles(dir), stamp(done), String(names(done).length)];
}

function groupStamps(): string[] {
  const root = groupsRoot(BANK);
  return [stamp(root), ...names(root).map(n => stamp(join(root, n, 'group.json')))];
}

export function bankFingerprint(): string {
  const parts = [
    ...backlogProjects().flatMap(projectStamps),
    ...groupStamps(),
    stamp(syncCachePath(BANK)),
    stamp(learnIndexPath(BANK)),
    stamp(learnProposalsDir(BANK)),
  ];
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}
