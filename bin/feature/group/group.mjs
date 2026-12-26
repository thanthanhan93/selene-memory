// Group command: routes inbox, drop, learn, explain, decide, proposals, report and schedule subcommands.
import { BANK } from '../../infra/roots.mjs';
import { repoRoot } from '../../infra/git.mjs';
import { readGroups, resolveGroup, appendInbox, dropLesson } from '../../entity/group-memory.mjs';
import { runLearn } from './learn.mjs';
import { runExplain, runDecide, runProposals } from './proposals.mjs';
import { runSchedule } from './schedule.mjs';
import { runReport } from './report.mjs';
import { usageError } from '../../infra/help.mjs';

const USAGE = 'usage: bank group <inbox <text...>|drop <text...>|learn|explain|decide|proposals|report|schedule>';

function parseGroupFlag(args) {
  let group = '';
  const parts = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--group') {
      if (i + 1 >= args.length) return { error: 'bank: group: --group needs a name' };
      group = args[++i];
    } else parts.push(args[i]);
  }
  return { group, text: parts.join(' ').trim() };
}

function pickGroup(explicit) {
  if (explicit) return { name: explicit };
  const r = resolveGroup(process.cwd(), BANK);
  if (r.kind === 'group') return { name: r.group.name };
  if (r.kind === 'multi') return { error: `bank: this directory belongs to several groups (${r.groups.join(', ')}); pass --group <name>` };
  return { error: 'bank: no group for this directory; pass --group <name>' };
}

export async function groupMain(args = []) {
  const [sub, ...rest] = args;
  if (sub === 'inbox' || sub === 'drop') {
    const parsed = parseGroupFlag(rest);
    if (parsed.error) { console.error(usageError('group', parsed.error)); return 2; }
    if (!parsed.text) { console.error(usageError('group', USAGE)); return 2; }
    const picked = pickGroup(parsed.group);
    if (picked.error) { console.error(usageError('group', picked.error)); return 2; }
    try {
      if (!readGroups(BANK).some(g => g.name === picked.name)) {
        console.error(usageError('group', `bank: group ${sub}: unknown group ${picked.name}`));
        return 2;
      }
      if (sub === 'inbox') {
        const session = process.env.CLAUDE_SESSION_ID || process.env.ORCA_SESSION_ID || process.env.OPENCODE_SESSION_ID || process.env.AGY_CONVERSATION_ID || '';
        const cwd = process.cwd();
        const repo = repoRoot(cwd) || cwd;
        appendInbox(picked.name, parsed.text, {
          bank: BANK,
          meta: {
            ...(session ? { session } : {}),
            ...(repo ? { repo } : {}),
          },
        });
        console.log(`inbox: appended to ${picked.name}`);
      } else {
        const r = dropLesson(picked.name, parsed.text, { bank: BANK });
        console.log(`dropped: removed ${r.removed} line(s) from ${picked.name}`);
      }
    } catch (e) {
      console.error(`bank: group ${sub}: ${/** @type {Error} */ (e).message}`);
      return 1;
    }
    return 0;
  }
  if (sub === 'learn') return await runLearn(rest);
  if (sub === 'explain') return runExplain(rest);
  if (sub === 'decide') return runDecide(rest);
  if (sub === 'proposals') return runProposals(rest);
  if (sub === 'report') return runReport(rest);
  if (sub === 'schedule') return runSchedule(rest);
  console.error(usageError('group', USAGE));
  return 2;
}
