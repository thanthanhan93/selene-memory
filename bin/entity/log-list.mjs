// Session log list entity: the one owner of recent session log entries and lines.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { project } from '../infra/git.mjs';
import { dirs, mds, load2 } from '../infra/fs.mjs';
import { ageText, day, clock } from '../infra/time.mjs';
import { logSlug, logOpenMs, closedMs } from './log.mjs';
import { DAY_MS } from '../infra/config.mjs';

/** @typedef {{ t: number, f: string, run: string, openMs: number, closedMs: number, mtimeMs: number }} RecentEntry */
/** @param {number} days */
export function recentData(days) {
  const since = Date.now() - days * DAY_MS;
  /** @type {Record<string, RecentEntry[]>} */
  const byProj = {};
  /** @param {string} p @param {RecentEntry} e */
  const add = (p, e) => (byProj[p] ||= []).push(e);
  for (const p of dirs(join(BANK, 'work'))) {
    const logBase = join(BANK, 'work', p, 'log');
    const logFiles = [
      ...mds(logBase).map(f => ({ f, file: join(logBase, f), archived: false })),
      ...mds(join(logBase, 'archive')).map(f => ({ f, file: join(logBase, 'archive', f), archived: true })),
    ];
    for (const { f, file, archived } of logFiles) {
      const ft = load2(file), closed = closedMs(ft);
      let t = closed, mtimeMs = 0;
      try { mtimeMs = statSync(file).mtimeMs; } catch { continue; }
      if (!t) t = mtimeMs;
      if (t >= since) add(p, { t, f, run: archived ? 'archived' : '', openMs: logOpenMs(f) || t, closedMs: closed, mtimeMs });
    }
  }
  const me = project(), names = Object.keys(byProj).sort((a, b) => (/** @type {number} */ (/** @type {unknown} */ (b === me)) - /** @type {number} */ (/** @type {unknown} */ (a === me))) || a.localeCompare(b));
  return names.map(p => ({ proj: p, entries: byProj[p].sort((a, b) => b.openMs - a.openMs || b.f.localeCompare(a.f)) }));
}
/** @param {RecentEntry} e @param {number} now */
function logLines(e, now) {
  const o = new Date(e.openMs), c = e.closedMs ? new Date(e.closedMs) : null;
  const end = c ? `${day(c) === day(o) ? '' : day(c) + ' '}${clock(c)} closed` : (e.run ? 'curated, no close time' : `open ${ageText(now - e.mtimeMs)}`);
  return [`  ${day(o)} ${clock(o)} -> ${end}  ${logSlug(e.f)}`];
}
/** @param {number} days @param {number} [now] */
export function recentLines(days, now = Date.now()) {
  /** @type {string[]} */
  const lines = [];
  for (const { proj, entries } of recentData(days)) {
    if (entries.length) lines.push(`${proj}:`, ...entries.flatMap(e => logLines(e, now)));
  }
  return { lines };
}
