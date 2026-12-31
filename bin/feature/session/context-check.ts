// Context check hook: reads a hook event on stdin and warns when session context passes its limit.
import { rmSync, existsSync, writeFileSync, openSync, fstatSync, readSync, closeSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bankDir } from '../../infra/roots.ts';
import { ensureGitExclude, project } from '../../infra/git.ts';
import { say, stopBlock } from '../../infra/hook.ts';
import { botRoleFromCwd, isOrcaDispatched, isValidHandle, isWorkerRole, markWorkerSession, orcaTerminalHandle, parseLeadKickoff, readRoleEntry, readSessionRoles, writeRoleEntry } from '../../entity/role-map.ts';
import { cfg, cfgOverride } from '../../infra/config.ts';
import { isRecord } from '../../infra/util.ts';
type Cli = 'opencode' | 'claude' | 'agy' | 'fallback';
const LEAD_KEY: Record<Cli, string> = {
  opencode: 'context.lead_handoff_tokens_opencode',
  claude: 'context.lead_handoff_tokens_claude',
  agy: 'context.lead_handoff_tokens_agy',
  fallback: 'context.lead_handoff_tokens',
};

function detectCli(h: Record<string, unknown>, transcriptType?: string): Cli {
  if (h.cli === 'opencode' || h.cli === 'claude' || h.cli === 'agy') return h.cli;
  if (h.hook_event_name === 'opencode') return 'opencode';
  if (transcriptType === 'PLANNER_RESPONSE') return 'agy';
  if (transcriptType === 'assistant') return 'claude';
  return 'fallback';
}

function threshold(cli: Cli, lead: boolean): number {
  const leadLimit = cfgOverride(LEAD_KEY[cli]) ?? cfgOverride('context.lead_handoff_tokens') ?? cfg(LEAD_KEY[cli]);
  if (lead) return leadLimit;
  return cfgOverride('context.warn_tokens') ?? Math.round(leadLimit * cfg('context.warn_ratio'));
}

const CTX_TAIL = 1 << 20;
const TURN_EVENTS = new Set(['UserPromptSubmit', 'opencode']);
const COMPACT_NOTE = 'Leave out of the summary any context size or token count and any advice to run /handoff or /compact taken from a "Context <N>k tokens" warning: it measured the context before this compaction.\n';
const leadMessage = (k: number) => `Context ${k}k tokens, past the lead limit. HANDOFF REQUIRED. Do not start a new unit or compact. Finish only the unit already in progress, if any. Then follow "Handoff at context limit" in prompts/commands/lead/SKILL.md and wait for the coordinator to replace you.`;
const HANDOFF_FILE = '.bank-handoff.md';
const workerMessage = (k: number) => `Context ${k}k tokens, past the worker limit. HANDOFF REQUIRED. Do not start a new unit or compact. Finish only the unit already in progress, if any. If the unit in progress completes the task, send worker_done instead of a handoff. If worker_done was already sent, do not write a handoff. Otherwise write a handoff file ${HANDOFF_FILE} in the current directory with Settled, Pending and Next sections, then send its absolute path to the coordinator: orca orchestration send --type handoff --subject 'Worker handoff' --body '<path>'. Wait for a fresh worker to take over.`;
const dispatchMarker = (san: string) => join(tmpdir(), `bank-ctx-dispatch-${san}`);
function clearDispatchCache(san: string) {
  if (san) rmSync(dispatchMarker(san), { force: true });
}
function orcaWorkerActive(handle: string, sessionId: string, san: string): boolean {
  const file = san ? dispatchMarker(san) : '';
  if (file && existsSync(file)) return readFileSync(file, 'utf8').trim() === '1';
  let active = false;
  try { active = isOrcaDispatched({ handle, sessionId }); } catch {}
  if (file) writeFileSync(file, active ? '1' : '0');
  return active;
}
const markKind = (mark: string): string | null => {
  try { return existsSync(mark) ? readFileSync(mark, 'utf8').trim() : null; } catch { return null; }
};
const markSeen = (mark: string, kind: string) => {
  const k = markKind(mark);
  return k !== null && (k === '' || k === kind);
};
const markClear = (mark: string, kind: string) => {
  if (markSeen(mark, kind)) rmSync(mark, { force: true });
};
function turnNudge(h: Record<string, unknown>, san: string, out: string[]) {
  const f = join(tmpdir(), `bank-turns-${san}`);
  let n = 0, born = Date.now();
  const prev = existsSync(f) ? readFileSync(f, 'utf8').trim().split(/\s+/) : [];
  if (prev.length === 2 && /^\d+$/.test(prev[0]) && /^\d+$/.test(prev[1])) { n = +prev[0]; born = +prev[1]; }
  writeFileSync(f, `${n + 1} ${born}`); // birth kept in content: birthtimeMs is unreliable on some filesystems
  const every = cfg('context.turn_nudge_turns');
  if ((n + 1) % every !== 0) return;
  const proj = project(typeof h.cwd === 'string' ? h.cwd : undefined);
  if (!proj) return;
  const d = join(bankDir(), 'work', proj, 'log');
  let ents: string[]; try { ents = readdirSync(d); } catch { ents = []; }
  const logged = ents.some(x => { try { return statSync(join(d, x)).mtimeMs > born; } catch { return false; } });
  if (!logged) out.push(`bank: ${every} user turns this session, no bank log written yet. If a decision was settled or a piece of work finished, write the log now and update the claimed backlog item's Todo (protocol ## Write).`);
}
function contextCheck(input: string) {
  let parsed: unknown; try { parsed = JSON.parse(input); } catch { return; }
  if (!isRecord(parsed)) return;
  const out: string[] = [];
  try { collect(parsed, out); } finally { if (out.length) say(String(parsed.hook_event_name ?? ''), out.join('\n')); }
}
function collect(h: Record<string, unknown>, out: string[]) {
  const san = String(h.session_id || '').replace(/\W/g, '');
  const mark = join(tmpdir(), `bank-ctx-guard-${san}`);
  const stamp = join(tmpdir(), `bank-ctx-compact-${san}`);
  // PreCompact stdout (exit 0) is the summary instruction (Claude Code hooks doc, "PreCompact output").
  if (h.hook_event_name === 'PreCompact') { if (h.session_id) { rmSync(mark, { force: true }); clearDispatchCache(san); writeFileSync(stamp, String(Date.now())); } process.stdout.write(COMPACT_NOTE); return; }
  try {
    collectEvent(h, out, san, mark, stamp);
  } finally {
    if (h.hook_event_name === 'Stop' || h.hook_event_name === 'opencode') clearDispatchCache(san);
  }
}
function collectEvent(h: Record<string, unknown>, out: string[], san: string, mark: string, stamp: string) {
  const stop = h.hook_event_name === 'Stop', post = h.hook_event_name === 'PostToolUse', open = h.hook_event_name === 'opencode';
  if (h.agent_id) return;
  if (h.hook_event_name === 'UserPromptSubmit') clearDispatchCache(san);
  const handle = orcaTerminalHandle();
  const entry = handle ? readRoleEntry(handle, bankDir()) : null;
  const roleWorker = handle ? entry?.mode === 'worker' : isWorkerRole(botRoleFromCwd(typeof h.cwd === 'string' && h.cwd ? h.cwd : process.cwd()));
  const turn = typeof h.hook_event_name === 'string' && TURN_EVENTS.has(h.hook_event_name);
  const sessionRole = typeof h.session_id === 'string' && h.session_id ? readSessionRoles(bankDir()).get(h.session_id) : undefined;
  let lead = entry?.role === 'lead' || sessionRole === 'lead';
  if (!lead && turn && typeof h.prompt === 'string' && parseLeadKickoff(h.prompt) !== null) {
    lead = true;
    if (typeof h.session_id === 'string' && h.session_id) markWorkerSession(h.session_id, bankDir(), 'lead');
    if (handle && !entry && isValidHandle(handle) && existsSync(bankDir())) writeRoleEntry(handle, 'lead', { bank: bankDir() });
  }
  if (!handle && roleWorker && !lead) return;
  const orcaHandle = handle && isValidHandle(handle) ? handle : '';
  const orcaSessionId = String(process.env.ORCA_AGENT_SESSION_ID || '').trim();
  const potentialWorker = !lead && entry?.mode !== 'main' && Boolean(orcaHandle || orcaSessionId);
  if (post && !lead && !potentialWorker) return;
  if (post && (!h.session_id || (lead ? markSeen(mark, 'lead') : !potentialWorker && markSeen(mark, 'ordinary')))) return;
  if (turn && san && (!roleWorker || lead)) turnNudge(h, san, out);
  const tokens = h.tokens;
  const hasTok = typeof tokens === 'number';
  const transcriptPath = typeof h.transcript_path === 'string' ? h.transcript_path : '';
  if ((!hasTok && (!transcriptPath || !h.session_id)) || (stop && (!h.session_id || (lead && markSeen(mark, 'lead')) || (!lead && !potentialWorker && (!h.stop_hook_active || markSeen(mark, 'ordinary')))))) return;
  const warn = (t: number, transcriptType?: string) => {
    const cli = detectCli(h, transcriptType);
    const limit = threshold(cli, true);
    const k = Math.round(t / 1000);
    if (lead) {
      if (t < limit) { markClear(mark, 'lead'); return; }
      if (open && markSeen(mark, 'lead')) return;
      if (stop || post || open) writeFileSync(mark, 'lead');
      const msg = (open ? 'context-check: ' : '') + leadMessage(k);
      if (stop) stopBlock(msg); else out.push(msg);
      return;
    }
    if (potentialWorker && t >= limit) {
      if (orcaWorkerActive(orcaHandle, orcaSessionId, san)) {
        if (markSeen(mark, 'worker')) return;
        writeFileSync(mark, 'worker');
        ensureGitExclude(typeof h.cwd === 'string' && h.cwd ? h.cwd : process.cwd(), HANDOFF_FILE);
        const msg = (open ? 'context-check: ' : '') + workerMessage(k);
        if (stop) stopBlock(msg); else out.push(msg);
        return;
      }
      markClear(mark, 'worker');
    }
    if (potentialWorker && t < limit) markClear(mark, 'worker');
    if (post) return;
    if (t < threshold(cli, false)) { markClear(mark, 'ordinary'); return; }
    if (stop && !h.stop_hook_active) return;
    if (open && markSeen(mark, 'ordinary')) return;
    if (stop || post || open) writeFileSync(mark, 'ordinary');
    out.push((open ? 'context-check: ' : '') + `Context ${k}k tokens. Write bank log, then ask user to run /handoff and /compact.`);
  };
  if (hasTok) return warn(tokens);
  if (!transcriptPath || !existsSync(transcriptPath)) return; // Claude Code writes the transcript after turn 1's UserPromptSubmit: no usage to read yet
  const fd = openSync(transcriptPath, 'r'), size = fstatSync(fd).size, n = Math.min(size, CTX_TAIL), buf = Buffer.alloc(n);
  try { readSync(fd, buf, 0, n, size - n); } finally { closeSync(fd); }
  let cutoff = 0; try { cutoff = Number(readFileSync(stamp, 'utf8')) || 0; } catch {}
  for (const l of buf.toString('utf8').split('\n').reverse()) {
    let parsed: unknown; try { parsed = JSON.parse(l); } catch { continue; }
    if (!isRecord(parsed)) continue;
    if (parsed.subtype === 'compact_boundary') return warn(Number(isRecord(parsed.compactMetadata) ? parsed.compactMetadata.postTokens : 0) || 0, 'assistant');
    const u = parsed.type === 'assistant' && !parsed.isSidechain && isRecord(parsed.message) && isRecord(parsed.message.usage) ? parsed.message.usage : null;
    const t = u
      ? (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0)
      : (parsed.type === 'PLANNER_RESPONSE' ? (Number(parsed.input_tokens) || 0) + (Number(parsed.cache_read_tokens) || 0) : 0);
    if (!t) continue;
    const timestamp = typeof parsed.timestamp === 'string' ? parsed.timestamp : typeof parsed.created_at === 'string' ? parsed.created_at : '';
    if (Date.parse(timestamp) < cutoff) return;
    return warn(t, u ? 'assistant' : 'PLANNER_RESPONSE');
  }
}

export { contextCheck };
