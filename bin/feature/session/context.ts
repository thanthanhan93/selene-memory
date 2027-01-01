// Context command: prints session context blocks for agents, hooks and subagents.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bankDir, noBankMsg, ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { load2, clip, cap } from '../../infra/fs.ts';
import { orcaTerminalHandle, isOrcaDispatched, isValidHandle, readSessionHandle, resolveSessionRole, writeRoleEntry, markWorkerSession, botRoleFromCwd } from '../../entity/role-map.ts';
import { botContext } from '../../entity/bot.ts';
import { groupContextBlocks, groupListText, guideText, groupNotebook, groupDir, inboxText, meDroppedSectionsText, mePath } from '../../entity/group-memory.ts';
import { DISPATCH_REL, PSTACK_MODELS_REL, parseModels, renderAgyExtraModelRows, renderRoleSheetRows } from '../../entity/pstack-models.ts';
import { usageError } from '../../infra/help.ts';

const GROUP_PROTOCOL = new URL('../../../prompts/group-protocol.md', import.meta.url);
const BANK_BIN = fileURLToPath(new URL('../../bank.ts', import.meta.url));
const BANK_REF = fileURLToPath(new URL('../../../prompts/protocol', import.meta.url)).replace(/\/$/, '');
const resolve = (t: string) => t.trim()
  .replaceAll('${MEMORY_BANK:-$HOME/bank}', () => bankDir())
  .replaceAll('${BANK_BIN}', () => BANK_BIN)
  .replaceAll('${BANK_REF}', () => BANK_REF);
export const groupProtocol = () => resolve(load2(GROUP_PROTOCOL));
const PROTOCOL_PART_LIMIT = 10000;

const CLIS = ['claude', 'opencode', 'agy'];
const WORKER_SUBS = ['rules', 'protocol'];

const SUBAGENT_WRAP = (text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } });
const SUBAGENT_TRUNC = '\n[truncated to fit hook output limit]';

function cutLines(text: string, maxChars: number) {
  if (text.length <= maxChars) return { text, kept: text.length };
  if (maxChars <= SUBAGENT_TRUNC.length) return { text: SUBAGENT_TRUNC.slice(0, Math.max(0, maxChars)), kept: 0 };
  const budget = maxChars - SUBAGENT_TRUNC.length;
  let out = '';
  for (const line of text.split('\n')) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > budget) break;
    out = next;
  }
  if (!out) {
    let n = budget;
    if (n > 0 && /[\ud800-\udbff]/.test(text[n - 1])) n--;
    out = text.slice(0, n);
  }
  return { text: out + SUBAGENT_TRUNC, kept: out.length };
}

function fitClaudeSubagent(blocks: string[], limit: number) {
  const full = blocks.join('\n\n');
  if (SUBAGENT_WRAP(full).length <= limit) return { text: full, truncated: false, cut: [] };
  const minKeep = blocks.map(b => Math.min(b.length, Math.min(b.split('\n')[0].length, 200) + SUBAGENT_TRUNC.length + 1));
  const render = (f: number) => {
    const cuts = blocks.map((b, i) => cutLines(b, Math.min(b.length, Math.max(minKeep[i], Math.floor(b.length * f)))));
    return { text: cuts.map(c => c.text).join('\n\n'), cuts };
  };
  const cutOf = (r: ReturnType<typeof render>) => blocks.map((b, i) => ({ block: b, chars: b.length - r.cuts[i].kept })).filter(c => c.chars > 0);
  let lo = 0, hi = 1, best = render(0);
  if (SUBAGENT_WRAP(best.text).length > limit) return { text: best.text, truncated: true, cut: cutOf(best) };
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    const candidate = render(mid);
    if (SUBAGENT_WRAP(candidate.text).length <= limit) { best = candidate; lo = mid; } else hi = mid;
  }
  return { text: best.text, truncated: true, cut: cutOf(best) };
}

function capGroupHook(text: string, limit: number) {
  if (text.length < limit) return { text, cut: 0 };
  const marker = '\n[truncated to output cap]\n';
  const out = cap(text, limit);
  const kept = out.endsWith(marker) ? out.length - marker.length : out.length;
  return { text: out, cut: Math.max(0, text.length - kept) };
}

function fitMeWithGroupList(me: string, list: string, limit: number, meFile: string): { text: string; cut: number } {
  const joined = [me, list].filter(Boolean).join('\n\n');
  if (joined.length < limit) return { text: joined, cut: 0 };
  const note = `\n[truncated to output cap; read the rest at ${meFile}]`;
  let keep = limit - 1 - note.length - 2 - (list ? list.length : 0);
  if (!me || keep <= 0) return capGroupHook(joined, limit);
  if (/[\ud800-\udbff]/.test(me[keep - 1])) keep--;
  const kept = me.slice(0, keep);
  return { text: [kept + note, list].filter(Boolean).join('\n\n'), cut: me.length - kept.length };
}

function blockLabel(block: string) {
  const head = block.split('\n')[0];
  if (head === '# How I work (me.md)') return 'me.md';
  const g = /^# Group (\S+) guide$/.exec(head);
  if (g) return 'guide.md';
  if (head === '# Groups') return 'groups list';
  return head.slice(0, 40);
}

function subagentMain(args: string[]) {
  const cli = args[args.indexOf('--cli') + 1], worker = args.includes('--worker');
  if (!args.includes('--cli') || !CLIS.includes(cli)) { console.error(usageError('context', `usage: bank context subagent --cli <${CLIS.join('|')}> [--worker]`)); return 0; }
  if (!existsSync(bankDir())) return 0;
  try {
    const claude = cli === 'claude', sliceMax = cfg('context.slice_max_chars');
    const blocks = groupContextBlocks({ cwd: process.cwd(), mode: worker ? 'worker' : 'subagent', bank: bankDir() });
    let text = blocks.join('\n\n');
    if (!text) return 0;
    if (claude) {
      const limit = Math.min(PROTOCOL_PART_LIMIT, sliceMax);
      const fitted = fitClaudeSubagent(blocks, limit);
      text = fitted.text;
      if (fitted.truncated) {
        const what = fitted.cut.map(c => `${c.chars} chars from ${blockLabel(c.block)}`).join(', ');
        console.error(`bank: subagent context over ${limit} chars; truncated${what ? ` ${what}` : ''}`);
      }
    }
    process.stdout.write(claude ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } }) : text + '\n');
  } catch (e) { (cli === 'claude' ? console.error : console.log)(`bank: context subagent failed: ${clip((e as Error).message)}`); }
  return 0;
}

function groupNotebookMain(rest: string[]) {
  const name = rest[0];
  if (!name) { console.error(usageError('context', 'usage: bank context group <name>')); return 0; }
  if (!existsSync(bankDir())) return 0;
  if (!existsSync(groupDir(name, bankDir()))) { console.error(`bank: context group: unknown group ${name}`); return 0; }
  const text = groupNotebook(name, bankDir());
  if (text) process.stdout.write(text + '\n');
  return 0;
}

type RoleInfo = Awaited<ReturnType<typeof resolveSessionRole>>;

function defaultWorkerWhenOrca(roleInfo: RoleInfo, handle: string, cwd: string, sessionId = ''): RoleInfo {
  if (roleInfo.hit && roleInfo.mode === 'main') return roleInfo;
  if (roleInfo.mode === 'worker') return roleInfo;
  if (botRoleFromCwd(cwd)) return roleInfo;
  const h = isValidHandle(handle) ? handle : '';
  const s = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!h && !s) return roleInfo;
  return isOrcaDispatched({ handle: h, sessionId: s }) ? { ...roleInfo, mode: 'worker' } : roleInfo;
}

async function roleMain(args: string[]) {
  const si = args.indexOf('--session'), sid = si >= 0 ? (args[si + 1] || '') : '';
  if (!existsSync(bankDir())) {
    process.stdout.write(JSON.stringify({ hit: false, role: null, mode: 'main' }) + '\n');
    return 0;
  }
  const handle = (sid ? readSessionHandle(sid, bankDir()) : '') || orcaTerminalHandle();
  const sessionId = String(process.env.ORCA_AGENT_SESSION_ID || '').trim();
  const r = defaultWorkerWhenOrca(await resolveSessionRole({ handle, cwd: process.cwd(), bank: bankDir(), source: 'opencode' }), handle, process.cwd(), sessionId);
  if (r.hit && r.role && sid) markWorkerSession(sid, bankDir(), r.role);
  const botCtx = !handle && r.hit && r.role && r.mode !== 'worker' && botRoleFromCwd(process.cwd()) === r.role ? botContext(r.role) : null;
  process.stdout.write(JSON.stringify({ hit: r.hit, role: r.role, mode: r.mode, ...(botCtx ? { context: botCtx } : {}) }) + '\n');
  return 0;
}

function leadModelBlocks() {
  const modelsPath = join(ROOT, PSTACK_MODELS_REL);
  if (!existsSync(modelsPath)) return [];
  const dispatchPath = join(ROOT, DISPATCH_REL);
  const dispatchText = existsSync(dispatchPath) ? readFileSync(dispatchPath, 'utf8') : '';
  const parsed = parseModels(readFileSync(modelsPath, 'utf8'), dispatchText);
  return [renderRoleSheetRows(parsed.roles), renderAgyExtraModelRows(parsed.models)].filter(Boolean);
}

async function leadMain() {
  if (!existsSync(bankDir())) return 0;
  const handle = orcaTerminalHandle();
  const sessionId = String(process.env.ORCA_AGENT_SESSION_ID || '').trim();
  const prev = defaultWorkerWhenOrca(await resolveSessionRole({ handle, cwd: process.cwd(), bank: bankDir(), source: 'context lead', logMiss: false }), handle, process.cwd(), sessionId);
  if (handle && isValidHandle(handle)) writeRoleEntry(handle, 'lead', { bank: bankDir() });
  const modelBlocks = leadModelBlocks();
  const parts = prev.mode === 'worker'
    ? [groupProtocol().trim(), meDroppedSectionsText(bankDir()), inboxText(process.cwd(), bankDir()), ...modelBlocks].filter(Boolean)
    : modelBlocks;
  if (parts.length) process.stdout.write(parts.join('\n\n') + '\n');
  return 0;
}

export async function contextMain([sub, ...rest]: string[]) {
  if (sub === 'lead') return leadMain();
  if (sub === 'role') return roleMain(rest);
  if (sub === 'subagent') return subagentMain(rest);
  if (sub === 'group') return groupNotebookMain(rest);
  if (!['rules', 'glossary', 'protocol'].includes(sub)) {
    console.error(usageError('context', 'usage: bank context <rules | glossary [--inbox] | protocol [--part 1|2] | lead | group <name> | role [--session <id>] | subagent --cli <claude|opencode|agy> [--worker]>'));
    return 0;
  }
  const partArg = sub === 'protocol' && rest.includes('--part') ? rest[rest.indexOf('--part') + 1] : '';
  if (sub === 'protocol' && rest.includes('--part') && partArg !== '1' && partArg !== '2') {
    console.error(usageError('context', 'usage: bank context protocol [--part 1|2]'));
    return 0;
  }
  if (sub === 'rules' && !existsSync(bankDir())) { console.error(noBankMsg()); return 0; }
  if (!existsSync(bankDir())) return 0;
  const handle = orcaTerminalHandle();
  const sessionId = String(process.env.ORCA_AGENT_SESSION_ID || '').trim();
  const roleInfo = defaultWorkerWhenOrca(await resolveSessionRole({ handle, cwd: process.cwd(), bank: bankDir(), source: `context ${sub}` }), handle, process.cwd(), sessionId);
  if (roleInfo.mode === 'worker') {
    if (!WORKER_SUBS.includes(sub)) return 0;
  } else {
    const botCtx = !handle && roleInfo.hit && roleInfo.role && botRoleFromCwd(process.cwd()) === roleInfo.role ? botContext(roleInfo.role) : null;
    if (botCtx && !botCtx.includes(sub)) return 0;
  }
  try {
    const limit = Math.min(PROTOCOL_PART_LIMIT, cfg('context.slice_max_chars'));
    const cmdName = sub === 'glossary' && rest.includes('--inbox') ? 'glossary --inbox' : sub;
    const writeGroup = (fitted: { text: string; cut: number }, label: string, newline = true) => {
      if (fitted.cut > 0) console.error(`bank: context ${cmdName} over ${limit} chars; cut ${fitted.cut} chars from ${label}`);
      process.stdout.write(newline ? fitted.text + '\n' : fitted.text);
    };
    if (sub === 'glossary') {
      if (rest.includes('--inbox')) {
        const text = inboxText(process.cwd(), bankDir());
        if (text) writeGroup(capGroupHook(text, limit), 'inbox');
      } else {
        const me = groupContextBlocks({ cwd: process.cwd(), mode: 'main', bank: bankDir() }).find(b => b.startsWith('# How I work (me.md)'));
        const list = roleInfo.mode === 'worker' ? '' : groupListText(process.cwd(), bankDir());
        const parts = [me, list].filter(Boolean);
        if (parts.length) {
          const listed = me && list ? fitMeWithGroupList(me, list, limit, mePath(bankDir())) : capGroupHook(parts.join('\n\n'), limit);
          writeGroup(listed, parts.length > 1 ? 'me.md and group list' : 'me.md');
        }
      }
    } else if (sub === 'protocol') {
      const guide = guideText(process.cwd(), bankDir());
      const out = roleInfo.mode === 'worker'
        ? (partArg === '1' ? '' : (guide ? guide + '\n' : ''))
        : partArg === '1' ? groupProtocol() : partArg === '2' ? (guide ? guide + '\n' : '') : [groupProtocol().trim(), guide].filter(Boolean).join('\n\n') + '\n';
      const label = roleInfo.mode === 'worker' ? 'guide.md'
        : partArg === '1' ? 'group protocol'
          : partArg === '2' ? 'guide.md'
            : 'group protocol and guide';
      if (out) writeGroup(capGroupHook(out, limit), label, false);
    } else if (sub === 'rules') {
      if (roleInfo.mode === 'worker') {
        const me = groupContextBlocks({ cwd: process.cwd(), mode: 'worker', bank: bankDir() }).find(b => b.startsWith('# How I work (me.md)'));
        if (me) writeGroup(capGroupHook(me, limit), 'me.md');
      }
    }
  } catch (e) { console.log(`bank: context ${sub} failed: ${clip((e as Error).message)}`); }
  return 0;
}
