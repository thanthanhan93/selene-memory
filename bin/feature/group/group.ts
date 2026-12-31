// Group command: routes inbox, drop, learn, explain, decide, proposals, report and schedule subcommands.
import { bankDir } from '../../infra/roots.ts';
import { repoRoot } from '../../infra/git.ts';
import { readGroups, resolveGroup, appendInbox, dropLesson } from '../../entity/group-memory.ts';
import { runLearn } from './learn.ts';
import { runExplain, runDecide, runProposals } from './proposals.ts';
import { runSchedule } from './schedule.ts';
import { runReport } from './report.ts';
import { usageError } from '../../infra/help.ts';

const USAGE = 'usage: bank group <inbox <text...>|drop <text...>|learn|explain|decide|proposals|report|schedule>';

function parseGroupFlag(args: string[]): { error?: string; group: string; text: string } {
  let group = '';
  const parts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--group') {
      if (i + 1 >= args.length) return { error: 'bank: group: --group needs a name', group: '', text: '' };
      group = args[++i];
    } else parts.push(args[i]);
  }
  return { group, text: parts.join(' ').trim() };
}

function pickGroup(explicit: string): { error?: string; name: string } {
  if (explicit) return { name: explicit };
  const r = resolveGroup(process.cwd(), bankDir());
  if (r.kind === 'group') return { name: r.group.name };
  if (r.kind === 'multi') return { error: `bank: this directory belongs to several groups (${r.groups.join(', ')}); pass --group <name>`, name: '' };
  return { error: 'bank: no group for this directory; pass --group <name>', name: '' };
}

export async function groupMain(args: string[] = [], stdin?: string): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'inbox' || sub === 'drop') {
    const parsed = parseGroupFlag(rest);
    if (parsed.error) { console.error(usageError('group', parsed.error)); return 2; }
    if (!parsed.text) { console.error(usageError('group', USAGE)); return 2; }
    const picked = pickGroup(parsed.group);
    if (picked.error) { console.error(usageError('group', picked.error)); return 2; }
    try {
      if (!readGroups(bankDir()).some(g => g.name === picked.name)) {
        console.error(usageError('group', `bank: group ${sub}: unknown group ${picked.name}`));
        return 2;
      }
      if (sub === 'inbox') {
        const session = process.env.CLAUDE_SESSION_ID || process.env.ORCA_SESSION_ID || process.env.OPENCODE_SESSION_ID || process.env.AGY_CONVERSATION_ID || '';
        const cwd = process.cwd();
        const repo = repoRoot(cwd) || cwd;
        appendInbox(picked.name, parsed.text, {
          bank: bankDir(),
          meta: {
            ...(session ? { session } : {}),
            ...(repo ? { repo } : {}),
          },
        });
        console.log(`inbox: appended to ${picked.name}`);
      } else {
        const r = dropLesson(picked.name, parsed.text, { bank: bankDir() });
        console.log(`dropped: removed ${r.removed} line(s) from ${picked.name}`);
      }
    } catch (e) {
      console.error(`bank: group ${sub}: ${(e as Error).message}`);
      return 1;
    }
    return 0;
  }
  if (sub === 'learn') return await runLearn(rest);
  if (sub === 'explain') return runExplain(rest, { stdin });
  if (sub === 'decide') return runDecide(rest);
  if (sub === 'proposals') return runProposals(rest);
  if (sub === 'report') return runReport(rest);
  if (sub === 'schedule') return runSchedule(rest);
  console.error(usageError('group', USAGE));
  return 2;
}
