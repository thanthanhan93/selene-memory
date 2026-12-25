import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../../bin/infra/roots.mjs';
import { parse } from '../../bin/infra/frontmatter.mjs';
import { KINDS, bdir, colorOf, donePr, listDoneIn, parentOf, titleOf } from '../../bin/entity/backlog.mjs';
import { readSyncCache, syncKey } from '../../bin/entity/cache.mjs';
import { mask } from './mask.mjs';

/** @typedef {{ project: string, id: string, key: string, title: string, kind: string, date: string, pr: number | null, prState: string | null, parent: string, color: string }} DoneRecord */

/** @type {Map<string, { stamp: string, records: DoneRecord[] }>} */
const memo = new Map();

/** @param {string} project */
function doneStamp(project) {
  const dir = join(bdir(project), 'done');
  try { return `${statSync(dir).mtimeMs}:${readdirSync(dir).join('|')}`; } catch { return '-'; }
}

/** @param {string} project @returns {DoneRecord[]} */
function readDone(project) {
  const cache = /** @type {Record<string, { pr?: number | null, prState?: string | null }>} */ (readSyncCache(BANK));
  return listDoneIn(BANK, project).map(d => {
    const p = parse(d.text);
    const kind = String(p.fm?.kind ?? '');
    const sync = cache[syncKey(project, d.id)];
    return {
      project,
      id: d.id,
      key: typeof p.fm?.key === 'string' && p.fm.key.trim() ? p.fm.key.trim() : d.id,
      title: mask(titleOf(p.body, d.id)),
      kind: KINDS.includes(kind) ? kind : '',
      date: d.date,
      pr: donePr(d.text) ?? sync?.pr ?? null,
      prState: sync?.prState ?? null,
      parent: parentOf({ body: p.body }) ?? '',
      color: colorOf(p.fm),
    };
  });
}

/** Done tickets of one project, newest first; re-read only when the done folder changed. */
export function doneRecords(/** @type {string} */ project) {
  const stamp = `${doneStamp(project)}:${readSyncCacheStamp()}`;
  const hit = memo.get(project);
  if (hit?.stamp === stamp) return hit.records;
  const records = readDone(project).sort((x, y) => y.date.localeCompare(x.date) || x.id.localeCompare(y.id));
  memo.set(project, { stamp, records });
  return records;
}

function readSyncCacheStamp() {
  try { return `${statSync(join(BANK, '.cache', 'backlog-sync.json')).mtimeMs}`; } catch { return '-'; }
}
