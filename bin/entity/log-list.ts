// Session log list entity: the one owner of recent session log entries and lines.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { project } from '../infra/git.ts';
import { dirs, mds } from '../infra/fs.ts';
import { today, day, clock } from '../infra/time.ts';
import { logSlug, logOpenMs } from './log.ts';
import { DAY_MS } from '../infra/config.ts';

interface RecentEntry { f: string; openMs: number; changedMs: number; archived: boolean }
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
      let changedMs = 0;
      try { changedMs = statSync(file).mtimeMs; } catch { continue; }
      if (changedMs >= since) add(p, { f, openMs: logOpenMs(f) || changedMs, changedMs, archived });
    }
  }
  const me = project(), names = Object.keys(byProj).sort((a, b) => Number(b === me) - Number(a === me) || a.localeCompare(b));
  return names.map(p => ({ proj: p, entries: byProj[p].sort((a, b) => b.openMs - a.openMs || b.f.localeCompare(a.f)) }));
}
const datedClock = (d: Date) => `${today(d)} ${clock(d)}`;
const monthDayClock = (d: Date) => `${day(d)} ${clock(d)}`;
function logLines(e: RecentEntry) {
  const o = new Date(e.openMs), c = new Date(e.changedMs);
  const arch = e.archived ? ' archived' : '';
  if (o.getFullYear() !== c.getFullYear()) return [`  ${datedClock(o)} -> ${datedClock(c)}${arch}  ${logSlug(e.f)}`];
  const changed = today(o) === today(c) ? clock(c) : monthDayClock(c);
  return [`  ${monthDayClock(o)} -> ${changed}${arch}  ${logSlug(e.f)}`];
}
export function recentLines(days: number, projectFilter?: string) {
  const lines: string[] = [];
  for (const { proj, entries } of recentData(days, projectFilter)) {
    if (entries.length) lines.push(`${proj}:`, ...entries.flatMap(e => logLines(e)));
  }
  return { lines };
}
