// Session log list entity: the one owner of recent session log entries and lines.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { project } from '../infra/git.ts';
import { dirs, mds, load2 } from '../infra/fs.ts';
import { ageText, day, clock } from '../infra/time.ts';
import { logSlug, logOpenMs, closedMs } from './log.ts';
import { DAY_MS } from '../infra/config.ts';

interface RecentEntry { t: number; f: string; run: string; openMs: number; closedMs: number; mtimeMs: number }
export function recentData(days: number, projectFilter?: string) {
  const since = Date.now() - days * DAY_MS;
  const byProj: Record<string, RecentEntry[]> = {};
  const add = (p: string, e: RecentEntry) => (byProj[p] ||= []).push(e);
  const projects = projectFilter ? [projectFilter] : dirs(join(bankDir(), 'work'));
  for (const p of projects) {
    const logBase = join(bankDir(), 'work', p, 'log');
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
  const me = project(), names = Object.keys(byProj).sort((a, b) => Number(b === me) - Number(a === me) || a.localeCompare(b));
  return names.map(p => ({ proj: p, entries: byProj[p].sort((a, b) => b.openMs - a.openMs || b.f.localeCompare(a.f)) }));
}
function logLines(e: RecentEntry, now: number) {
  const o = new Date(e.openMs), c = e.closedMs ? new Date(e.closedMs) : null;
  const end = c ? `${day(c) === day(o) ? '' : day(c) + ' '}${clock(c)} closed` : (e.run ? 'curated, no close time' : `open ${ageText(now - e.mtimeMs)}`);
  return [`  ${day(o)} ${clock(o)} -> ${end}  ${logSlug(e.f)}`];
}
export function recentLines(days: number, now: number = Date.now(), projectFilter?: string) {
  const lines: string[] = [];
  for (const { proj, entries } of recentData(days, projectFilter)) {
    if (entries.length) lines.push(`${proj}:`, ...entries.flatMap(e => logLines(e, now)));
  }
  return { lines };
}
