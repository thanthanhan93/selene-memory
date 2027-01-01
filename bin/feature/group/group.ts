// Group command: routes inbox, drop, learn, explain, decide, proposals, report and schedule subcommands.
import { bankDir } from '../../infra/roots.ts';
import { repoRoot } from '../../infra/git.ts';
import { readGroups, resolveGroup, appendInbox, dropLesson, type GroupConfig } from '../../entity/group-memory.ts';
import { readOwnerMessages } from '../../entity/owner-messages.ts';
import { runLearn } from './learn.ts';
import { buildInGroup } from './learn-model.ts';
import { runExplain, runDecide, runProposals } from './proposals.ts';
import { runSchedule } from './schedule.ts';
import { runReport } from './report.ts';
import { usageError } from '../../infra/help.ts';

const USAGE = 'usage: bank group <inbox <text...>|drop <text...>|learn|explain|decide|proposals|report|schedule>';

const SESSION_ENV = [
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'ORCA_SESSION_ID',
  'ORCA_AGENT_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'AGY_CONVERSATION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
];

function sessionId() {
  for (const name of SESSION_ENV) {
    const value = process.env[name];
    if (value) return value;
  }
  return '';
}

const LINK_STOPWORDS = new Set([
  'and', 'any', 'are', 'but', 'can', 'did', 'does', 'for', 'from', 'had', 'has', 'have', 'her', 'him', 'his',
  'into', 'its', 'not', 'our', 'out', 'she', 'should', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'they', 'this', 'those', 'too', 'use', 'used', 'using', 'very', 'was', 'were', 'what', 'when', 'where', 'which',
  'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

function linkTokens(text: string) {
  const out = new Set<string>();
  for (const word of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 3 || LINK_STOPWORDS.has(word)) continue;
    out.add(word.endsWith('ies') && word.length > 4
      ? `${word.slice(0, -3)}y`
      : (word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
  }
  return out;
}

function messageMatchesInbox(ownerText: string, inboxText: string) {
  const owner = linkTokens(ownerText);
  const inbox = linkTokens(inboxText);
  if (!owner.size || !inbox.size) return false;
  let shared = 0;
  for (const t of inbox) if (owner.has(t)) shared++;
  if (shared === 0) return false;
  const shorter = Math.min(owner.size, inbox.size);
  if (shorter === 1) return owner.size === inbox.size && shared === 1;
  return shared >= 2 && shared / shorter >= 0.5;
}

function sourceLinkFor(session: string, text: string, group: GroupConfig, now: number) {
  if (!session) return null;
  let messages;
  try {
    messages = readOwnerMessages({ inGroup: buildInGroup(group), sinceMs: 0, untilMs: now, onIssue: () => {} });
  } catch (e) {
    console.error(`bank: group inbox: source link: ${(e as Error).message}`);
    return null;
  }
  const candidates = messages.filter(m => m.session === session && typeof m.at === 'string' && m.at !== '' && m.ms <= now);
  if (!candidates.length) return null;
  const latest = Math.max(...candidates.map(m => m.ms));
  const atLatest = candidates.filter(m => m.ms === latest);
  if (new Set(atLatest.map(m => m.sourceId)).size !== 1) return null;
  const hit = atLatest[0];
  if (!messageMatchesInbox(hit.msg, text)) return null;
  return { sourceId: hit.sourceId, session: hit.session, sourceEventId: hit.sourceEventId };
}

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
      const group = readGroups(bankDir()).find(g => g.name === picked.name);
      if (!group) {
        console.error(usageError('group', `bank: group ${sub}: unknown group ${picked.name}`));
        return 2;
      }
      if (sub === 'inbox') {
        const session = sessionId();
        const cwd = process.cwd();
        const repo = repoRoot(cwd) || cwd;
        const sourceLink = sourceLinkFor(session, parsed.text, group, Date.now());
        appendInbox(picked.name, parsed.text, {
          bank: bankDir(),
          meta: {
            ...(session ? { session } : {}),
            ...(repo ? { repo } : {}),
            ...(sourceLink ? { sourceLink } : {}),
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
