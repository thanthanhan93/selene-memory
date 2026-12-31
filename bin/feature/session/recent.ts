// Recent command: lists recent session logs across projects or for one project.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir, noBankMsg } from '../../infra/roots.ts';
import { cap } from '../../infra/fs.ts';
import { recentLines } from '../../entity/log-list.ts';
import { isProjectName, projectList } from '../../entity/project.ts';
import { usageError } from '../../infra/help.ts';

const USAGE = 'usage: bank recent [--days N] [--project <name>]';

function parseArgs(args: string[]): { ok: true; days: number; projectFilter?: string } | { ok: false } {
  let daysStr = '2';
  let projectFilter: string | undefined;
  let seenDays = false;
  let seenProj = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--days') {
      if (seenDays || i + 1 >= args.length || !/^[1-9]\d*$/.test(args[i + 1])) return { ok: false };
      seenDays = true;
      daysStr = args[++i];
    } else if (a === '--project') {
      if (seenProj || i + 1 >= args.length || !args[i + 1] || !isProjectName(args[i + 1])) return { ok: false };
      seenProj = true;
      projectFilter = args[++i];
    } else {
      return { ok: false };
    }
  }
  return { ok: true, days: Number(daysStr), ...(projectFilter ? { projectFilter } : {}) };
}

function recent(days: number, projectFilter?: string) {
  const { lines } = recentLines(days, Date.now(), projectFilter);
  console.log(cap([`recent (${days}d; newest open time first; local times; "open" = no closed: and not curated, age since last edit):`, ...(lines.length ? lines : ['no sessions logged'])].join('\n')));
}

export function recentMain(args: string[]) {
  const parsed = parseArgs(args.filter(Boolean));
  if (!parsed.ok) { console.error(usageError('recent', USAGE)); return 2; }
  if (!existsSync(bankDir())) { console.error(noBankMsg()); return 2; }
  if (parsed.projectFilter && !projectList(bankDir()).includes(parsed.projectFilter) && !existsSync(join(bankDir(), 'work', parsed.projectFilter))) {
    console.error(`bank: recent: unknown project '${parsed.projectFilter}'`);
    return 2;
  }
  try { recent(parsed.days, parsed.projectFilter); } catch (e) { console.error(`bank: recent: ${(e as Error).message}`); return 1; }
  return 0;
}
