import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../../bin/infra/roots.mjs';
import { bdir } from '../../bin/entity/backlog.mjs';
import { syncCachePath } from '../../bin/entity/cache.mjs';
import { groupsRoot } from '../../bin/entity/group-memory.mjs';
import { learnIndexPath, learnProposalsDir } from '../../bin/entity/learn-proposals.mjs';
import { backlogProjects } from './tickets.mjs';

/** @param {string} path */
function stamp(path) {
  try { const s = statSync(path); return `${path}:${s.mtimeMs}:${s.size}`; } catch { return `${path}:-`; }
}

/** @param {string} dir */
function names(dir) {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

/** @param {string} dir */
function stampedFiles(dir) {
  return names(dir).filter(n => n.endsWith('.md') || n.endsWith('.claim')).map(n => stamp(join(dir, n)));
}

/** @param {string} project */
function projectStamps(project) {
  const dir = bdir(project), done = join(dir, 'done');
  return [stamp(dir), ...stampedFiles(dir), stamp(done), String(names(done).length)];
}

function groupStamps() {
  const root = groupsRoot(BANK);
  return [stamp(root), ...names(root).map(n => stamp(join(root, n, 'group.json')))];
}

/** Cheap fingerprint of every file the board reads: stat only, no file is opened. */
export function bankFingerprint() {
  const parts = [
    ...backlogProjects().flatMap(projectStamps),
    ...groupStamps(),
    stamp(syncCachePath(BANK)),
    stamp(learnIndexPath(BANK)),
    stamp(learnProposalsDir(BANK)),
  ];
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}
