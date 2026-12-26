// Context check hook: reads a hook event on stdin and warns when session context passes its limit.
import { rmSync, existsSync, writeFileSync, openSync, fstatSync, readSync, closeSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BANK } from '../../infra/roots.mjs';
import { project } from '../../infra/git.mjs';
import { say, stopBlock } from '../../infra/hook.mjs';
import { botRoleFromCwd, isValidHandle, isWorkerRole, markWorkerSession, orcaTerminalHandle, parseLeadKickoff, readRoleEntry, readSessionRoles, writeRoleEntry } from '../../entity/role-map.mjs';
import { cfg } from '../../infra/config.mjs';
const CTX_TAIL = 1 << 20;
const TURN_EVENTS = new Set(['UserPromptSubmit', 'opencode']);
const COMPACT_NOTE = 'Leave out of the summary any context size or token count and any advice to run /handoff or /compact taken from a "Context <N>k tokens" warning: it measured the context before this compaction.\n';
/** @param {number} k */
const leadMessage = k => `Context ${k}k tokens, past the lead limit. HANDOFF REQUIRED. Do not start a new unit or compact. Finish only the unit already in progress, if any. Then follow "Handoff at context limit" in prompts/commands/lead/SKILL.md and wait for the coordinator to replace you.`;
/** @param {Record<string, unknown>} h @param {string} san @param {string[]} out */
function turnNudge(h, san, out) {
  const f = join(tmpdir(), `bank-turns-${san}`);
  let n = 0, born = Date.now();
  const prev = existsSync(f) ? readFileSync(f, 'utf8').trim().split(/\s+/) : [];
  if (prev.length === 2 && /^\d+$/.test(prev[0]) && /^\d+$/.test(prev[1])) { n = +prev[0]; born = +prev[1]; }
  writeFileSync(f, `${n + 1} ${born}`); // birth kept in content: birthtimeMs is unreliable on some filesystems
  const every = cfg('context.turn_nudge_turns');
  if ((n + 1) % every !== 0) return;
  const proj = project(/** @type {string} */ (h.cwd));
  if (!proj) return;
  const d = join(BANK, 'work', proj, 'log');
  /** @type {string[]} */
  let ents; try { ents = readdirSync(d); } catch { ents = []; }
  const logged = ents.some(x => { try { return statSync(join(d, x)).mtimeMs > born; } catch { return false; } });
  if (!logged) out.push(`bank: ${every} user turns this session, no bank log written yet. If a decision was settled or a piece of work finished, write the log now and update the claimed backlog item's Todo (protocol ## Write).`);
}
/** @param {string} input */
function contextCheck(input) {
  let h; try { h = JSON.parse(input); } catch { return; }
  /** @type {string[]} */
  const out = [];
  try { collect(h, out); } finally { if (out.length) say(h.hook_event_name, out.join('\n')); }
}
/** @param {Record<string, unknown> & { transcript_path: string }} h @param {string[]} out */
function collect(h, out) {
  const san = String(h.session_id || '').replace(/\W/g, '');
  const stop = h.hook_event_name === 'Stop', post = h.hook_event_name === 'PostToolUse', open = h.hook_event_name === 'opencode', mark = join(tmpdir(), `bank-ctx-guard-${san}`);
  const stamp = join(tmpdir(), `bank-ctx-compact-${san}`);
  // PreCompact stdout (exit 0) is the summary instruction (Claude Code hooks doc, "PreCompact output"): the warning below sizes the pre-compact context, stale after it.
  if (h.hook_event_name === 'PreCompact') { if (h.session_id) { rmSync(mark, { force: true }); writeFileSync(stamp, String(Date.now())); } process.stdout.write(COMPACT_NOTE); return; }
  const handle = orcaTerminalHandle();
  const entry = handle ? readRoleEntry(handle, BANK) : null;
  const isWorker = handle ? entry?.mode === 'worker' : isWorkerRole(botRoleFromCwd(typeof h.cwd === 'string' && h.cwd ? h.cwd : process.cwd()));
  if (isWorker) return;
  const turn = TURN_EVENTS.has(/** @type {string} */ (h.hook_event_name));
  const sessionRole = h.session_id ? readSessionRoles(BANK).get(h.session_id) : undefined;
  let lead = entry?.role === 'lead' || sessionRole === 'lead';
  if (!lead && turn && typeof h.prompt === 'string' && parseLeadKickoff(h.prompt) !== null) {
    lead = true;
    if (h.session_id) markWorkerSession(h.session_id, BANK, 'lead');
    if (handle && !entry && isValidHandle(handle) && existsSync(BANK)) writeRoleEntry(handle, 'lead', { bank: BANK });
  }
  if (post && (!lead || !h.session_id || h.agent_id || existsSync(mark))) return;
  if (turn && san) turnNudge(h, san, out);
  const hasTok = typeof h.tokens === 'number';
  if ((!hasTok && (!h.transcript_path || !h.session_id)) || (stop && (!h.session_id || existsSync(mark) || (!lead && !h.stop_hook_active)))) return;
  /** @param {number} t */
  const warn = t => {
    if (t < cfg(lead ? 'context.lead_handoff_tokens' : 'context.warn_tokens')) return;
    if (open && existsSync(mark)) return;
    if (stop || post || open) writeFileSync(mark, '');
    const k = Math.round(t / 1000);
    const msg = (h.hook_event_name === 'opencode' ? 'context-check: ' : '') + (lead ? leadMessage(k) : `Context ${k}k tokens. Write bank log, then ask user to run /handoff and /compact.`);
    if (lead && stop) stopBlock(msg); else out.push(msg);
  };
  if (hasTok) return warn(/** @type {number} */ (h.tokens));
  if (!existsSync(h.transcript_path)) return; // Claude Code writes the transcript after turn 1's UserPromptSubmit: no usage to read yet
  const fd = openSync(h.transcript_path, 'r'), size = fstatSync(fd).size, n = Math.min(size, CTX_TAIL), buf = Buffer.alloc(n);
  try { readSync(fd, buf, 0, n, size - n); } finally { closeSync(fd); }
  let cutoff = 0; try { cutoff = Number(readFileSync(stamp, 'utf8')) || 0; } catch {}
  for (const l of buf.toString('utf8').split('\n').reverse()) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o?.subtype === 'compact_boundary') return warn(o.compactMetadata?.postTokens || 0);
    const u = o.type === 'assistant' && !o.isSidechain && o.message?.usage;
    const t = u
      ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      : (o.type === 'PLANNER_RESPONSE' ? (o.input_tokens || 0) + (o.cache_read_tokens || 0) : 0);
    if (!t) continue;
    if (Date.parse(o.timestamp || o.created_at) < cutoff) return;
    return warn(t);
  }
}

export { contextCheck };
