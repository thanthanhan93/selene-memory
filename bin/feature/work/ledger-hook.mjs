import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BANK } from '../../infra/roots.mjs';
import { branch, project } from '../../infra/git.mjs';
import { orcaJson } from '../../infra/orca.mjs';
import { appendAction, FINDING_KINDS, GENERIC_ROLE, readActions, withLedgerLock } from '../../entity/action-ledger.mjs';
import { bdir, claimedBy } from '../../entity/backlog.mjs';
import { isProjectName } from '../../entity/project.mjs';
import { botRoleFromCwd, isValidHandle, orcaTerminalHandle, readLaunchEntry, readRoleEntry, readSessionHandle, readSessionRoles, roleMode, writeLaunchEntry, writeRoleEntry, writeSpawningMarker } from '../../entity/role-map.mjs';
import { hasFlag, readFlag, resolveToken, splitCommandSegments } from '../../infra/shell-parse.mjs';
import { usageError } from '../../infra/help.mjs';
import { readStdin } from '../../infra/stdin.mjs';

const REVIEWER_ROLES = new Set(['reviewer']);
const GENERIC_WORKER_TYPES = new Set(['poteto-agent']);
/** Role a later dispatch row cannot beat: unknown, the generic subagent role, or a generic worker type. @param {unknown} role */
export const isRefinableRole = role => role === '?' || role === GENERIC_ROLE || GENERIC_WORKER_TYPES.has(/** @type {string} */ (role));
const AGENT_TYPE_ROLES = /** @type {Record<string, string>} */ ({
  'thermo-nuclear-code-quality-review-subagent': 'reviewer',
  'thermo-nuclear-review-subagent': 'reviewer',
});
const AGENT_TOOLS = new Set(['Agent', 'invoke_subagent']);
const SHELL_CLAUSE_PREFIXES = new Set(['do', 'then', 'else']);
const CLI_MAP = { antigravity: 'agy', claude: 'claude', opencode: 'opencode', agy: 'agy' };
const VERDICT_MAP = {
  APPROVE: 'APPROVE',
  CHANGES: 'CHANGES',
  REJECT: 'REJECT',
  REQUEST_CHANGES: 'CHANGES',
  CHANGES_REQUESTED: 'CHANGES',
  PASS: 'APPROVE',
  ISSUES: 'CHANGES',
};
const FINDING_KIND_SET = new Set(/** @type {readonly string[]} */ (FINDING_KINDS));
const SEVERITY_TAG_RE = /(?:^|[\s*])\[(critical|high|medium|low|nit)\](?:[ \t]*\[([^\s\]]+)\])?(?=[\s*:]|$)/gi;

/** @typedef {{ bank: string, cwd: string, env: NodeJS.ProcessEnv, cli: string }} HookCtx */

/** Ledger role of a CLI agent type: its bank role, `GENERIC_ROLE` for any other agent type, `?` when empty.
 * @param {unknown} raw */
function normalizeRole(raw) {
  const clean = String(raw ?? '').replace(/^(?:luna-bank|pstack):/, '').trim().toLowerCase();
  if (!clean) return '?';
  if (roleMode(clean)) return clean;
  return AGENT_TYPE_ROLES[clean] || GENERIC_ROLE;
}

const ROLE_MARKER_RE = /prompts\/commands\/lead\/SKILL\.md|^[ \t]*\/lead[ \t]+[a-z0-9][a-z0-9_-]*|prompts\/agents\/([a-z0-9-]+)\.md/gim;

/** Role a worker task spec names: its first lead marker (lead skill path, `/lead <id>`) or valid `prompts/agents/<role>.md`; `?` when none.
 * @param {unknown} specText */
export function roleFromSpec(specText) {
  for (const m of String(specText ?? '').matchAll(ROLE_MARKER_RE)) {
    if (m[1] === undefined) return 'lead';
    const role = normalizeRole(m[1]);
    if (roleMode(role)) return role;
  }
  return '?';
}

/** @param {unknown} text */
export function parseReportFields(text) {
  const s = String(text ?? '').replace(/\\r\\n|\\n/g, '\n');
  const stripBold = (/** @type {string} */ v) => v.trim().replace(/^\*{1,2}|\*{1,2}$/g, '').trim();
  const commitMatch = s.match(/^\*{0,2}COMMIT\*{0,2}:\*{0,2}\s*\*{0,2}([0-9a-f]{7,40})\b/mi);
  const testsMatch = s.match(/^\*{0,2}TESTS\*{0,2}:\*{0,2}\s*(.+)$/mi);
  const verdictMatch = s.match(/^\*{0,2}VERDICT\*{0,2}:\*{0,2}\s*(.+)$/mi);
  const reviewedMatch = s.match(/^\*{0,2}REVIEWED\*{0,2}:\*{0,2}\s*\*{0,2}([^\s*]+)/mi);
  const verdictRaw = verdictMatch ? stripBold(verdictMatch[1]) : null;
  const verdictToken = verdictRaw?.match(/^([A-Za-z_]+)\b/)?.[1]?.toUpperCase() || '';
  const verdict = Object.hasOwn(VERDICT_MAP, verdictToken) ? VERDICT_MAP[/** @type {keyof typeof VERDICT_MAP} */ (verdictToken)] : null;
  /** @type {Record<string, number>} */
  const findings = {};
  /** @type {Record<string, number>} */
  const findingsByKind = {};
  for (const m of s.matchAll(SEVERITY_TAG_RE)) {
    const sev = m[1].toLowerCase();
    findings[sev] = (findings[sev] || 0) + 1;
    const rawKind = m[2] ? m[2].toLowerCase() : '';
    const kind = FINDING_KIND_SET.has(rawKind) ? rawKind : 'other';
    findingsByKind[kind] = (findingsByKind[kind] || 0) + 1;
  }
  return {
    commit: commitMatch ? commitMatch[1] : null,
    tests: testsMatch ? stripBold(testsMatch[1]) : null,
    verdict,
    verdict_raw: verdict === null ? verdictRaw : null,
    range: reviewedMatch ? reviewedMatch[1] : null,
    findings: Object.keys(findings).length ? findings : null,
    findings_by_kind: Object.keys(findingsByKind).length ? findingsByKind : null,
  };
}

/** @param {unknown} resp @returns {string} */
function responseText(resp) {
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    const r = /** @type {Record<string, unknown>} */ (resp);
    if (typeof r.text === 'string') return r.text;
    if (typeof r.output === 'string') return r.output;
    if (typeof r.stdout === 'string') return r.stdout;
    try { return JSON.stringify(resp); } catch { return ''; }
  }
  return '';
}

/** @typedef {{ dispatchId: string, terminal: string | null, failedStage?: string, lastError?: string }} StartEntry */

/** @param {unknown} obj @returns {StartEntry | null} */
function extractStartEntry(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const rec = /** @type {Record<string, any>} */ (obj);
  const r = rec.result && typeof rec.result === 'object' ? rec.result : rec;
  const dispatchId = typeof r.dispatchId === 'string' ? r.dispatchId : (typeof r.dispatch_id === 'string' ? r.dispatch_id : null);
  if (!dispatchId) return null;
  const terminal = typeof r.terminal === 'string' ? r.terminal : null;
  return {
    dispatchId,
    terminal,
    ...(typeof r.failedStage === 'string' ? { failedStage: r.failedStage } : {}),
    ...(typeof r.lastError === 'string' ? { lastError: r.lastError } : {}),
  };
}

/** @param {unknown} resp @returns {StartEntry[]} */
function parseOrcaWorkerStartOutputs(resp) {
  const direct = extractStartEntry(resp);
  if (direct) return [direct];
  const text = responseText(resp);
  if (!text) return [];
  try {
    const parsed = extractStartEntry(JSON.parse(text));
    if (parsed) return [parsed];
  } catch {}
  /** @type {StartEntry[]} */
  const out = [];
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed = null;
    try { parsed = extractStartEntry(JSON.parse(trimmed)); } catch {}
    if (parsed && !seen.has(parsed.dispatchId)) {
      seen.add(parsed.dispatchId);
      out.push(parsed);
    }
  }
  if (out.length) return out;
  const matches = [...text.matchAll(/\b(ctx_[a-f0-9]+)\b/g)];
  for (let i = 0; i < matches.length; i++) {
    const dispatchId = matches[i][1];
    if (seen.has(dispatchId)) continue;
    seen.add(dispatchId);
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    const slice = text.slice(start, end);
    const terminal = slice.match(/\b(term_[a-f0-9-]+)\b/)?.[1]
      || (matches.length === 1 ? (text.match(/\b(term_[a-f0-9-]+)\b/)?.[1] || null) : null);
    out.push({ dispatchId, terminal });
  }
  return out;
}

/** @param {Record<string, any>} event @param {HookCtx} ctx */
function handleSubagentStart(event, { bank, cwd, env, cli }) {
  const childSession = event.agent_id || null;
  let role = normalizeRole(event.agent_type);
  if (isRefinableRole(role)) {
    const fromPrompt = roleFromSpec(event.prompt);
    if (fromPrompt !== '?') role = fromPrompt;
  }
  const model = event.model ? String(event.model) : null;
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(event.prompt ?? '')) : '';
  const detail = `via=subagent role=${role} model=${model || '-'} effort=- child=${childSession || '-'}`;
  appendAction(
    {
      action: 'dispatch',
      cli,
      session: event.session_id || '',
      role,
      ...(item ? { item } : {}),
      detail,
      meta: { via: 'subagent', model, effort: null, child_session: childSession, dispatch_id: null },
    },
    { bank, cwd, env },
  );
}

/** @param {Record<string, any>} event @param {HookCtx} ctx */
function handleSubagentDispatch(event, { bank, cwd, env, cli }) {
  const input = event.tool_input ?? {};
  const resp = event.tool_response && typeof event.tool_response === 'object' ? event.tool_response : {};
  const childSession = resp.agentId ?? resp.sessionID ?? resp.metadata?.sessionID ?? resp.output?.sessionID ?? null;
  const rawType = input.subagent_type ?? input.type_name ?? input.agent ?? input.role ?? '';
  let role = normalizeRole(rawType);
  if (isRefinableRole(role)) {
    const fromPrompt = roleFromSpec(input.prompt);
    if (fromPrompt !== '?') role = fromPrompt;
  }
  const requestedModel = input.model ? String(input.model) : null;
  const resolvedModel = resp.resolvedModel ? String(resp.resolvedModel) : null;
  const model = requestedModel || resolvedModel || null;
  const effort = input.effort ? String(input.effort) : null;
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(input.prompt ?? '')) : '';
  const detail = `via=subagent role=${role} model=${model || '-'} effort=${effort || '-'} child=${childSession || '-'}`;
  appendAction(
    {
      action: 'dispatch',
      cli,
      session: event.session_id || '',
      role,
      ...(item ? { item } : {}),
      detail,
      meta: { via: 'subagent', model, ...(resolvedModel ? { resolved_model: resolvedModel } : {}), effort, child_session: childSession, dispatch_id: null },
    },
    { bank, cwd, env },
  );
}

/**
 * @param {string | null} dispatchId
 * @param {NodeJS.ProcessEnv} env
 * @param {{ needSpec?: boolean, taskCache?: Map<string, { terminal: string | null, spec: string }> }} [opts]
 * @returns {{ terminal: string | null, spec: string }}
 */
function lookupOrcaWorker(dispatchId, env, { needSpec = false, taskCache } = {}) {
  if (!dispatchId) return { terminal: null, spec: '' };
  const cached = taskCache?.get(dispatchId);
  if (cached && (!needSpec || cached.spec)) return cached;
  const info = orcaJson(['orchestration', 'worker-show', '--dispatch', dispatchId], { env });
  if (!info || typeof info !== 'object') return { terminal: null, spec: '' };
  const terminal = typeof info.terminal === 'string' && isValidHandle(info.terminal) ? info.terminal : null;
  let spec = typeof info.spec === 'string' ? info.spec : (typeof info.task?.spec === 'string' ? info.task.spec : '');
  if (needSpec && !spec && typeof info.runId === 'string' && info.runId) {
    const taskList = orcaJson(['orchestration', 'task-list', '--run', info.runId, '--full'], { env });
    const tasks = Array.isArray(taskList?.tasks) ? taskList.tasks : [];
    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      const tSpec = typeof t.spec === 'string' ? t.spec : '';
      const tTerm = typeof t.assignee_handle === 'string' && isValidHandle(t.assignee_handle) ? t.assignee_handle : null;
      const tDisp = typeof t.dispatch_id === 'string' ? t.dispatch_id : (typeof t.dispatchId === 'string' ? t.dispatchId : '');
      if (tDisp && taskCache) taskCache.set(tDisp, { terminal: tTerm, spec: tSpec });
      if (((info.taskId && t.id === info.taskId) || (tDisp && tDisp === dispatchId)) && tSpec) spec = tSpec;
    }
  }
  return { terminal, spec };
}

/** Item claimed by a branch; '' when the project or branch is unknown.
 * @param {string} proj @param {string | undefined} br @param {string} bank */
const claimedItem = (proj, br, bank) => (proj && br && br !== '?' && br !== 'HEAD' ? claimedBy(proj, br, bank) : '');

/** Item the event's terminal is registered with, the terminal found by session id when no handle is given; '' when none.
 * @param {string} handle @param {string} session @param {string} bank */
function terminalItem(handle, session, bank) {
  const terminal = handle || (session ? readSessionHandle(session, bank) : '');
  return (terminal ? readRoleEntry(terminal, bank)?.item : '') || '';
}

/** Item for a dispatch: claim of the target worktree branch, else of the dispatcher's own branch, else the one open item id named in the spec.
 * @param {string} proj @param {string} bank @param {string} targetBranch @param {string} cwd @param {string} specText */
function dispatchItem(proj, bank, targetBranch, cwd, specText) {
  if (!proj) return '';
  const direct = claimedItem(proj, targetBranch, bank) || (project(cwd) === proj ? claimedItem(proj, branch(cwd), bank) : '');
  if (direct) return direct;
  let ids;
  try { ids = new Set(readdirSync(bdir(proj, bank)).filter(f => f.endsWith('.md') && f !== 'README.md').map(f => f.slice(0, -3))); } catch { return ''; }
  const tokens = (specText.match(/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/g) || []).map(w => w.replace(/\.md$/, ''));
  const named = new Set(tokens.filter(w => ids.has(w)));
  if (named.size === 1) return [...named][0];
  if (named.size > 1) return '';
  const keyMatched = new Set();
  for (const t of tokens) {
    if (!/^[A-Za-z]+-\d+$/.test(t)) continue;
    const low = t.toLowerCase();
    const hits = [...ids].filter(id => id === low || id.startsWith(`${low}-`));
    if (hits.length === 1) keyMatched.add(hits[0]);
  }
  return keyMatched.size === 1 ? [...keyMatched][0] : '';
}

/** Dispatch id of a worker-start whose output was filtered: the newest live-or-ready dispatch in the target worktree with no ledger dispatch row yet.
 * @param {string} wtPath @param {string} proj @param {string} bank @param {NodeJS.ProcessEnv} env
 * @returns {Array<{ dispatchId: string, terminal: string | null }>} */
function recoverDispatches(wtPath, proj, bank, env) {
  if (!wtPath || !existsSync(wtPath)) return [];
  const list = orcaJson(['orchestration', 'worker-list'], { env });
  if (!list || !Array.isArray(list.workers)) return [];
  const recorded = new Set();
  for (const row of readActions({ project: proj, bank })) {
    if (row.action === 'dispatch' && row.meta?.dispatch_id) recorded.add(row.meta.dispatch_id);
  }
  for (const w of list.workers) {
    const ws = typeof w?.workspace === 'string' ? w.workspace.replace(/^.*?::/, '') : '';
    if (!w?.dispatchId || ws !== wtPath || recorded.has(w.dispatchId)) continue;
    if (w.state !== 'ready' && w.state !== 'running') continue;
    const terminal = typeof w.terminal === 'string' ? w.terminal : null;
    return [{ dispatchId: w.dispatchId, terminal }];
  }
  return [];
}

/** Failure text of a failed worker-start: `error: start_failed: <stage>: <message>` when the JSON receipt lacks the fields.
 * @param {unknown} resp @returns {{ failedStage?: string, lastError?: string }} */
function startFailureFromText(resp) {
  const m = responseText(resp).match(/^error: start_failed: (?:([a-z_]+): )?(.+)$/m);
  if (!m) return {};
  return { ...(m[1] ? { failedStage: m[1] } : {}), lastError: m[2].trim() };
}

/** Terminal handle a `orca agent launch` reply names: `outcome.handle` of the JSON receipt, direct or `result`-wrapped; '' when absent.
 * @param {unknown} obj @returns {string} */
function extractLaunchHandle(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const rec = /** @type {Record<string, any>} */ (obj);
  const r = rec.result && typeof rec.result === 'object' ? rec.result : rec;
  const handle = r.outcome && typeof r.outcome === 'object' && typeof r.outcome.handle === 'string' ? r.outcome.handle : '';
  return isValidHandle(handle) ? handle : '';
}

/** @param {unknown} resp @returns {string} */
function launchHandleFromResponse(resp) {
  const direct = extractLaunchHandle(resp);
  if (direct) return direct;
  const text = responseText(resp);
  if (!text) return '';
  try {
    const parsed = extractLaunchHandle(JSON.parse(text));
    if (parsed) return parsed;
  } catch {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = extractLaunchHandle(JSON.parse(trimmed));
      if (parsed) return parsed;
    } catch {}
  }
  const handles = [...new Set(text.match(/\bterm_[A-Za-z0-9_.:-]+/g) || [])];
  return handles.length === 1 && isValidHandle(handles[0]) ? handles[0] : '';
}

/** Records a terminal launch for the later `worker-start --terminal`: cli, model and worktree of the launched agent, keyed by the reply's terminal handle. Writes no ledger row.
 * @param {string[]} tokens @param {Record<string, any>} event @param {HookCtx} ctx @param {Record<string, string>} assignments */
function handleOrcaAgentLaunch(tokens, event, { bank, cwd }, assignments) {
  const handle = launchHandleFromResponse(event.tool_response);
  if (!handle) return;
  const rawWt = readFlag(tokens, '--worktree');
  const wtValue = rawWt === 'current' ? 'current' : rawWt.replace(/^path:/, '');
  const worktree = wtValue === 'current'
    ? resolve(cwd)
    : wtValue
      ? resolve(cwd, resolveToken(wtValue, assignments))
      : '';
  try {
    writeLaunchEntry(handle, { cli: readCliFlag(tokens, '--agent', assignments), model: readCliFlag(tokens, '--model', assignments), worktree, bank });
  } catch {}
}

/** @param {{ tokens: string[], heredocIdx: number, op?: string }} seg @param {{ heredocIdx: number } | null} prevSeg @param {string[]} heredocs @param {Record<string, any>} event @param {HookCtx} ctx @param {StartEntry[]} dispatches @param {Record<string, string>} assignments @param {boolean} [failed] a failed launch: dedupe by dispatch id, never recover an id from worker-list */
function handleOrcaWorkerStart(seg, prevSeg, heredocs, event, { bank, cwd, env, cli }, dispatches, assignments, failed = false) {
  const { tokens } = seg;
  const terminalRaw = resolveToken(readFlag(tokens, '--terminal'), assignments);
  const terminalFlag = isValidHandle(terminalRaw) ? terminalRaw : '';
  const replyTerm = dispatches.map(d => d.terminal).find(Boolean) || '';
  let launch = terminalFlag ? readLaunchEntry(terminalFlag, bank) : null;
  if (!launch && replyTerm) launch = readLaunchEntry(replyTerm, bank);
  const rawWt = readFlag(tokens, '--worktree');
  if (!dispatches.length && (hasFlag(tokens, '--help') || hasFlag(tokens, '--dry-run') || (!rawWt && !launch?.worktree))) return;
  let wtPath = rawWt === 'current'
    ? resolve(cwd)
    : rawWt
      ? resolve(cwd, resolveToken(rawWt.replace(/^path:/, ''), assignments))
      : (launch?.worktree ? resolve(cwd, launch.worktree) : '');
  let recoveredAgent = '';
  if ((!wtPath || !existsSync(wtPath)) && dispatches.length && (terminalFlag || replyTerm)) {
    const dispatchId = dispatches[0].dispatchId;
    const show = orcaJson(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full'], { env });
    const startOptions = show?.worker?.startOptions;
    const resolvedWt = typeof startOptions?.resolvedWorktreeId === 'string' ? startOptions.resolvedWorktreeId : '';
    if (resolvedWt.includes('::')) wtPath = resolve(cwd, resolvedWt.replace(/^.*::/, ''));
    else if (resolvedWt) wtPath = resolve(cwd, resolvedWt);
    const effectiveAgent = typeof startOptions?.launch?.effective?.agent === 'string' ? startOptions.launch.effective.agent : '';
    if (effectiveAgent) recoveredAgent = effectiveAgent;
    const list = orcaJson(['orchestration', 'worker-list'], { env });
    for (const w of Array.isArray(list?.workers) ? list.workers : []) {
      if (w?.dispatchId === dispatchId && typeof w.agent === 'string' && w.agent) { recoveredAgent = w.agent; break; }
    }
  }
  const rawAgent = readCliFlag(tokens, '--agent', assignments) || launch?.cli || recoveredAgent || '';
  const targetCli = CLI_MAP[/** @type {keyof typeof CLI_MAP} */ (rawAgent.toLowerCase())] || rawAgent || cli;
  const model = readCliFlag(tokens, '--model', assignments) || launch?.model || null;
  const effort = readFlag(tokens, '--effort') || null;
  const specFile = readFlag(tokens, '--spec-file');
  let specText = readFlag(tokens, '--spec');
  if (!specText && specFile) {
    if (specFile === '-') {
      const idx = seg.heredocIdx >= 0 ? seg.heredocIdx : (seg.op === '|' && prevSeg && prevSeg.heredocIdx >= 0 ? prevSeg.heredocIdx : -1);
      if (idx >= 0) specText = heredocs[idx];
    } else {
      const absSpec = resolve(cwd, specFile);
      if (existsSync(absSpec)) try { specText = readFileSync(absSpec, 'utf8'); } catch {}
    }
  }
  const baseRole = roleFromSpec(specText);
  const specOnCommand = Boolean(specText) || Boolean(specFile);
  const specUnresolved = Boolean((specFile && specFile !== '-' && !specText) || specText.includes('$'));
  const needSpec = baseRole === '?' && (!specOnCommand || specUnresolved);
  const targetDir = wtPath && existsSync(wtPath) ? wtPath : cwd;
  const br = branch(targetDir) || undefined;
  const proj = project(targetDir);
  if (!dispatches.length && !failed) dispatches = recoverDispatches(wtPath, proj, bank, env);
  if (!dispatches.length) return;
  /** @type {Set<string>} */
  const recordedIds = new Set();
  if (failed) {
    for (const row of readActions({ project: proj, bank })) {
      if (row.action === 'dispatch' && row.meta?.dispatch_id) recordedIds.add(row.meta.dispatch_id);
    }
  }
  const baseItem = dispatchItem(proj, bank, br || '', cwd, specText);
  const needItemSpec = !baseItem && Boolean((specFile && specFile !== '-' && !specText) || specText.includes('$'));
  /** @type {Map<string, { terminal: string | null, spec: string }>} */
  const taskCache = new Map();
  for (const { dispatchId, terminal: parsedTerminal, failedStage, lastError } of dispatches) {
    if (failed && recordedIds.has(dispatchId)) continue;
    let role = baseRole;
    let terminal = parsedTerminal || terminalFlag || null;
    let item = baseItem;
    if (needSpec || needItemSpec) {
      const looked = lookupOrcaWorker(dispatchId, env, { needSpec: true, taskCache });
      if (looked.spec && !item) item = dispatchItem(proj, bank, br || '', cwd, looked.spec);
      if (looked.spec) {
        const recovered = roleFromSpec(looked.spec);
        if (recovered !== '?') role = recovered;
      }
      if (!terminal && looked.terminal) terminal = looked.terminal;
    }
    const knownRole = Boolean(roleMode(role));
    if (!failed && knownRole && !terminal) terminal = lookupOrcaWorker(dispatchId, env, { needSpec: false, taskCache }).terminal;
    if (!failed && knownRole && terminal && isValidHandle(terminal)) {
      try { writeRoleEntry(terminal, role, { bank, ...(item ? { item } : {}) }); } catch {}
    }
    const detail = `via=orca role=${role} cli=${targetCli} model=${model || '-'} effort=${effort || '-'} dispatch=${dispatchId}${failed ? ` status=failed stage=${failedStage || '-'}` : ''}`;
    appendAction(
      {
        action: 'dispatch',
        ...(proj ? { project: proj } : {}),
        cli: targetCli,
        session: event.session_id || '',
        ...(terminal ? { actor: terminal } : {}),
        role,
        ...(br ? { branch: br } : {}),
        ...(item ? { item } : {}),
        detail,
        meta: {
          via: 'orca', target_cli: targetCli, model, effort, child_session: null, dispatch_id: dispatchId, terminal,
          ...(failed ? { failed: true, failed_stage: failedStage || null, last_error: lastError || null } : {}),
        },
      },
      { bank, cwd: targetDir, env },
    );
  }
}

/** @param {string[]} tokens @param {Record<string, any>} event @param {HookCtx} ctx */
function handleOrcaWorkerDone(tokens, event, { bank, cwd, env, cli }) {
  if (readFlag(tokens, '--type') !== 'worker_done') return;
  const outcome = readFlag(tokens, '--outcome') || 'succeeded';
  let body = readFlag(tokens, '--body');
  const bodyFile = readFlag(tokens, '--body-file');
  if (!body && bodyFile) {
    const absBody = resolve(cwd, bodyFile);
    if (existsSync(absBody)) try { body = readFileSync(absBody, 'utf8'); } catch {}
  }
  const subject = readFlag(tokens, '--subject');
  const from = readFlag(tokens, '--from');
  const dispatchId = readFlag(tokens, '--dispatch-id') || null;
  const taskId = readFlag(tokens, '--task-id') || null;
  if (!dispatchId) return;
  const proj = project(cwd);
  const rows = proj ? readActions({ project: proj, bank }) : [];
  /** @param {Array<Record<string, any>>} ledger */
  const findDispatch = ledger => ledger.filter(r => r.action === 'dispatch' && r.meta?.dispatch_id === dispatchId).at(-1);
  /** @param {Array<Record<string, any>>} ledger */
  const needsUnitDone = ledger => findDispatch(ledger) !== undefined
    && !ledger.some(r => r.action === 'unit:done' && r.meta?.dispatch_id === dispatchId);
  const report = parseReportFields(`${subject}\n${body}`);
  if (!hasVerdict(report) && !needsUnitDone(rows)) return;
  const dispatchRow = findDispatch(rows);
  const handle = from || orcaTerminalHandle(env);
  const roleEntry = handle ? readRoleEntry(handle, bank) : null;
  let role = roleEntry?.role || undefined;
  const br = branch(cwd) || '';
  let item = claimedItem(proj, br, bank) || roleEntry?.item || '';
  if (!role && dispatchRow?.role && dispatchRow.role !== '?') role = dispatchRow.role;
  if (!item && dispatchRow?.item) item = dispatchRow.item;
  if ((!role || !item) && dispatchId) {
    const looked = lookupOrcaWorker(dispatchId, env, { needSpec: true });
    if (looked.spec) {
      if (!role) {
        const recovered = roleFromSpec(looked.spec);
        if (recovered !== '?') role = recovered;
      }
      if (!item && proj) item = dispatchItem(proj, bank, br, cwd, looked.spec);
    }
  }
  if (!item) item = terminalItem(handle, String(event.session_id || ''), bank);
  const detail = `dispatch=${dispatchId || '-'} role=${role || '?'} status=${outcome}${report.commit ? ` commit=${report.commit}` : ''}`;
  withLedgerLock(proj, () => {
    const current = readActions({ project: proj, bank });
    if (needsUnitDone(current)) {
      appendAction(
        {
          action: 'unit:done',
          project: proj,
          branch: br || '?',
          cli,
          session: event.session_id || '',
          ...(from ? { actor: from } : {}),
          ...(role ? { role } : {}),
          item,
          detail,
          meta: { via: 'orca', child_session: event.session_id || null, dispatch_id: dispatchId, task_id: taskId, status: outcome, commit: report.commit, tests: report.tests },
        },
        { bank, cwd, env },
      );
    }
    const sessionReview = current.some(r => r.action === 'review' && r.cli === cli
      && r.meta?.via === 'session' && String(r.session || '') === String(event.session_id || '')
      && sameReviewReport(r.meta, report));
    const latestReview = current.filter(r => r.action === 'review' && r.meta?.dispatch_id === dispatchId).at(-1);
    const repeatsLatestReview = latestReview !== undefined && sameReviewReport(latestReview.meta, report);
    if (isReview(role, report) && !sessionReview && !repeatsLatestReview) {
      appendAction(
        {
          action: 'review',
          project: proj,
          branch: br || '?',
          cli,
          session: event.session_id || '',
          ...(from ? { actor: from } : {}),
          role,
          item,
          detail: `dispatch=${dispatchId || '-'} verdict=${report.verdict || '-'} range=${report.range || '-'}`,
          meta: {
            via: 'orca',
            child_session: event.session_id || null,
            dispatch_id: dispatchId,
            verdict: report.verdict,
            ...(report.verdict === null && report.verdict_raw ? { verdict_raw: report.verdict_raw } : {}),
            range: report.range,
            findings: report.findings,
            findings_by_kind: report.findings_by_kind,
          },
        },
        { bank, cwd, env },
      );
    }
  }, { bank });
}

/** @param {string[]} tokens @param {Record<string, any>} event @param {HookCtx} ctx */
function handlePrOpen(tokens, event, { bank, cwd, env, cli }) {
  if (hasFlag(tokens, '--dry-run') || hasFlag(tokens, '--help') || hasFlag(tokens, '-h')) return;
  const head = readFlag(tokens, '--head');
  const text = responseText(event.tool_response);
  const urlMatch = text.match(/https:\/\/[^\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
  const fallbackUrlMatch = !urlMatch ? text.match(/https:\/\/[^\s]+\/pull\/(\d+)/) : null;
  const pr = urlMatch
    ? Number(urlMatch[3])
    : (fallbackUrlMatch
      ? Number(fallbackUrlMatch[1])
      : (text.match(/\bPR\s*#?(\d+)\b/i)?.[1] ? Number(/** @type {RegExpMatchArray} */ (text.match(/\bPR\s*#?(\d+)\b/i))[1]) : null));
  if (pr === null) return;
  const url = urlMatch ? urlMatch[0] : (fallbackUrlMatch ? fallbackUrlMatch[0] : null);
  const repoName = urlMatch ? urlMatch[2].replace(/\.git$/, '') : '';
  const proj = !project(cwd) && repoName && isProjectName(repoName) ? repoName : '';
  appendAction(
    {
      ...(proj ? { project: proj } : {}),
      action: 'pr:open',
      cli,
      session: event.session_id || '',
      ...(head ? { branch: head } : {}),
      detail: `PR #${pr}${url ? ` ${url}` : ''}`,
      meta: { pr, url },
    },
    { bank, cwd, env },
  );
}

/** @param {Array<Record<string, any>>} arr @param {string} cli @param {string} session @param {string} actor */
function findUnmatchedSubagent(arr, cli, session, actor) {
  if (session) {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].cli === cli && arr[i].session === session) return i;
    }
  }
  if (actor && actor !== '?') {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].cli === cli && arr[i].actor === actor) return i;
    }
  }
  return -1;
}

/** @param {Record<string, any> | undefined} meta @param {ReturnType<typeof parseReportFields>} report */
const sameReviewReport = (meta, report) => (meta?.verdict ?? null) === report.verdict
  && (meta?.verdict_raw ?? null) === (report.verdict === null ? report.verdict_raw : null)
  && (meta?.range ?? null) === report.range;

/** @param {ReturnType<typeof parseReportFields>} report */
const hasVerdict = report => Boolean(report.verdict || report.verdict_raw);

/** @param {unknown} role @param {ReturnType<typeof parseReportFields>} report */
const isReview = (role, report) => REVIEWER_ROLES.has(/** @type {string} */ (role)) && hasVerdict(report);

/** @param {Array<Record<string, any>>} rows @param {{ cli: string, actor: string, childSession: string | null, session?: string }} target */
function matchSubagentDispatch(rows, { cli, actor, childSession, session }) {
  if (childSession) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.action === 'dispatch' && r.meta?.via === 'subagent' && r.meta?.child_session === childSession) return r;
    }
  }
  if (!session && (!actor || actor === '?')) return null;
  /** @type {Set<string>} */
  const dispatchedChildIds = new Set();
  /** @type {Array<Record<string, any>>} */
  const unmatched = [];
  /** @type {Set<string>} */
  const stoppedChildren = new Set();
  for (const r of rows) {
    if (r.action === 'dispatch' && r.meta?.via === 'subagent') {
      if (r.meta?.child_session) dispatchedChildIds.add(r.meta.child_session);
      else unmatched.push(r);
    } else if (r.action === 'unit:done' && r.meta?.via === 'subagent') {
      if (r.meta?.child_session) {
        const key = `${r.cli}\0${r.meta.child_session}`;
        if (stoppedChildren.has(key)) continue;
        stoppedChildren.add(key);
      }
      if (r.meta?.child_session && dispatchedChildIds.has(r.meta.child_session)) continue;
      const idx = findUnmatchedSubagent(unmatched, r.cli, r.session || '', r.actor || '');
      if (idx !== -1) unmatched.splice(idx, 1);
    }
  }
  const idx = findUnmatchedSubagent(unmatched, cli, session || '', actor);
  return idx !== -1 ? unmatched[idx] : null;
}

/** @param {Record<string, any>} event @param {HookCtx} ctx */
function handleSubagentStop(event, { bank, cwd, env, cli }) {
  const childSession = event.agent_id || null;
  const session = event.session_id ? String(event.session_id) : '';
  const proj = project(cwd);
  const br = branch(cwd);
  const claimed = claimedItem(proj, br, bank);
  const fallbackItem = claimed || terminalItem(orcaTerminalHandle(env), session, bank);
  const actor = String(event.actor || orcaTerminalHandle(env) || '?');
  const status = event.status ? String(event.status) : 'stopped';
  const report = parseReportFields(event.last_assistant_message);
  withLedgerLock(proj, () => {
    const rows = readActions({ project: proj, bank });
    const first = childSession
      ? rows.find(r => r.action === 'unit:done' && r.cli === cli && r.meta?.via === 'subagent' && r.meta?.child_session === childSession)
      : undefined;
    const matched = !first ? matchSubagentDispatch(rows, { cli, actor, childSession, session }) : null;
    let role = first ? first.role : normalizeRole(event.agent_type);
    if (first) {
      if (isRefinableRole(role)) {
        const dispatchRole = rows.filter(r => r.action === 'dispatch' && r.cli === cli
          && r.meta?.via === 'subagent' && r.meta?.child_session === childSession
          && r.role && r.role !== '?').at(-1)?.role;
        if (dispatchRole) role = dispatchRole;
      }
    } else if (matched?.role && matched.role !== '?' && isRefinableRole(role)) {
      role = matched.role;
    }
    const item = (first ? first.item : claimed || matched?.item) || fallbackItem;
    if (matched) {
      appendAction(
        {
          action: 'unit:done',
          project: proj,
          branch: br || '?',
          cli,
          session: event.session_id || '',
          role,
          item,
          detail: `child=${childSession || '-'} role=${role} status=${status}${report.commit ? ` commit=${report.commit}` : ''}`,
          meta: { via: 'subagent', child_session: childSession, dispatch_id: null, status, commit: report.commit, tests: report.tests },
        },
        { bank, cwd, env },
      );
    }
    const latestReview = rows.filter(r => r.action === 'review' && r.cli === cli && r.meta?.via === 'subagent' && r.meta?.child_session === childSession).at(-1);
    const repeatsLatestReview = latestReview !== undefined && sameReviewReport(latestReview.meta, report);
    if (isReview(role, report) && !repeatsLatestReview) {
      appendAction(
        {
          action: 'review',
          project: proj,
          branch: br || '?',
          cli,
          session: event.session_id || '',
          role,
          item,
          detail: `child=${childSession || '-'} verdict=${report.verdict || '-'} range=${report.range || '-'}`,
          meta: {
            via: 'subagent',
            child_session: childSession,
            dispatch_id: null,
            verdict: report.verdict,
            ...(report.verdict === null && report.verdict_raw ? { verdict_raw: report.verdict_raw } : {}),
            range: report.range,
            findings: report.findings,
            findings_by_kind: report.findings_by_kind,
          },
        },
        { bank, cwd, env },
      );
    }
  }, { bank });
}

/** @param {Record<string, any>} event @param {HookCtx} ctx */
function handleSessionStop(event, { bank, cwd, env, cli }) {
  const sessionId = String(event.session_id || event.conversationId || '');
  const proj = project(cwd);
  const rawRole = event.agent_type || event.agent || event.role || '';
  let role = rawRole ? normalizeRole(rawRole) : '?';
  const given = String(event.actor || orcaTerminalHandle(env) || '');
  const actor = given && given !== '?' ? given : readSessionHandle(sessionId, bank);
  if (!roleMode(role)) {
    const entry = actor ? readRoleEntry(actor, bank) : null;
    if (entry?.role) role = entry.role;
    else {
      const sessionRole = sessionId ? readSessionRoles(bank).get(sessionId) : '';
      role = sessionRole || botRoleFromCwd(cwd) || '?';
    }
  }
  if (!REVIEWER_ROLES.has(role)) return;
  const report = parseReportFields(event.last_assistant_message);
  if (!(report.verdict || report.verdict_raw)) return;
  const br = branch(cwd);
  const item = claimedItem(proj, br, bank) || terminalItem(actor, sessionId, bank);
  withLedgerLock(proj, () => {
    const rows = readActions({ project: proj, bank });
    const latestReview = rows.filter(r => r.action === 'review' && r.cli === cli
      && (r.meta?.via === 'session' || r.meta?.via === 'orca')
      && String(r.session || '') === sessionId).at(-1);
    if (latestReview !== undefined && sameReviewReport(latestReview.meta, report)) return;
    appendAction(
      {
        action: 'review',
        project: proj,
        branch: br || '?',
        cli,
        session: sessionId,
        ...(actor ? { actor } : {}),
        role,
        item,
        detail: `session=${sessionId || '-'} verdict=${report.verdict || '-'} range=${report.range || '-'}`,
        meta: {
          via: 'session',
          child_session: null,
          dispatch_id: null,
          verdict: report.verdict,
          ...(report.verdict === null && report.verdict_raw ? { verdict_raw: report.verdict_raw } : {}),
          range: report.range,
          findings: report.findings,
          findings_by_kind: report.findings_by_kind,
        },
      },
      { bank, cwd, env },
    );
  }, { bank });
}

/** @param {string} cmd */
function normalizeBashSegments(cmd) {
  const { segments, heredocs, assignments } = splitCommandSegments(cmd);
  const normalized = segments.map(seg => {
    let tokens = seg.tokens;
    while (tokens.length && SHELL_CLAUSE_PREFIXES.has(tokens[0])) tokens = tokens.slice(1);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
    return { ...seg, tokens };
  });
  return { normalized, heredocs, assignments };
}

/** The orca CLI a segment's first token names: literal `orca`, `${ORCA_CLI_COMMAND:-orca}`, or a tracked variable holding either.
 * @param {{ tokens: string[] }} seg @param {Record<string, string>} assignments */
const isOrcaCli = (seg, assignments) => resolveToken(seg.tokens[0], assignments) === 'orca';

/** An agent or model flag value with same-command variables resolved; '' when the value still names a variable, so it is never persisted as cli or model.
 * @param {string[]} tokens @param {string} name @param {Record<string, string>} assignments */
const readCliFlag = (tokens, name, assignments) => {
  const v = resolveToken(readFlag(tokens, name), assignments);
  return v.includes('$') ? '' : v;
};

/**
 * @param {Record<string, unknown>} event
 * @param {{ cli?: string, bank?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function processLedgerHook(event, { cli: cliArg, bank = BANK, env = process.env } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || !existsSync(bank)) return;
  const cli = /** @type {string} */ (cliArg || event.cli || '?');
  const cwd = /** @type {string} */ (event.cwd || process.cwd());
  const hook = event.hook_event_name;
  if (hook === 'PreToolUse') {
    if (event.tool_name !== 'Bash') return;
    const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
    const { normalized, assignments } = normalizeBashSegments(cmd);
    const isWorkerStart = normalized.some(seg => (
      isOrcaCli(seg, assignments)
      && seg.tokens[1] === 'orchestration'
      && seg.tokens[2] === 'worker-start'
      && !hasFlag(seg.tokens, '--help')
      && !hasFlag(seg.tokens, '--dry-run')
    ));
    if (isWorkerStart) {
      try { writeSpawningMarker({ bank }); } catch (e) {
        const err = /** @type {Error} */ (e);
        console.error(`bank: ledger-hook: writeSpawningMarker: ${err.message}`);
      }
    }
    return;
  }
  if (hook === 'PostToolUse') {
    const tool = /** @type {string} */ (event.tool_name);
    if (AGENT_TOOLS.has(tool)) return handleSubagentDispatch(event, { bank, cwd, env, cli });
    if (tool === 'Bash') {
      const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
      const { normalized, heredocs, assignments } = normalizeBashSegments(cmd);
      const workerStartCount = normalized.filter(s => isOrcaCli(s, assignments) && s.tokens[1] === 'orchestration' && s.tokens[2] === 'worker-start').length;
      const startOutputs = workerStartCount > 0 ? parseOrcaWorkerStartOutputs(event.tool_response) : [];
      let workerStartIdx = 0;
      for (let i = 0; i < normalized.length; i++) {
        const seg = normalized[i];
        const { tokens } = seg;
        if (isOrcaCli(seg, assignments) && tokens[1] === 'orchestration' && tokens[2] === 'worker-start') {
          const dispatches = workerStartCount === 1
            ? startOutputs
            : (startOutputs[workerStartIdx] ? [startOutputs[workerStartIdx]] : []);
          workerStartIdx++;
          handleOrcaWorkerStart(seg, i > 0 ? normalized[i - 1] : null, heredocs, event, { bank, cwd, env, cli }, dispatches, assignments);
        } else if (isOrcaCli(seg, assignments) && tokens[1] === 'agent' && tokens[2] === 'launch') {
          handleOrcaAgentLaunch(tokens, event, { bank, cwd, env, cli }, assignments);
        } else if (isOrcaCli(seg, assignments) && tokens[1] === 'orchestration' && tokens[2] === 'send' && hasFlag(tokens, '--type')) {
          handleOrcaWorkerDone(tokens, event, { bank, cwd, env, cli });
        } else if ((tokens[0] === 'gh' || tokens[0] === 'gh-axi') && tokens[1] === 'pr' && tokens[2] === 'create') {
          handlePrOpen(tokens, event, { bank, cwd, env, cli });
        }
      }
      return;
    }
    return;
  }
  if (hook === 'PostToolUseFailure') {
    if (event.tool_name !== 'Bash') return;
    const cmd = String(/** @type {{ command?: unknown } | undefined} */ (event.tool_input)?.command ?? '');
    const { normalized, heredocs, assignments } = normalizeBashSegments(cmd);
    const starts = normalized.filter(s => isOrcaCli(s, assignments) && s.tokens[1] === 'orchestration' && s.tokens[2] === 'worker-start');
    if (starts.length !== 1) return;
    const resp = event.error ?? event.tool_response;
    const fromText = startFailureFromText(resp);
    const entries = parseOrcaWorkerStartOutputs(resp).map(e => ({ ...fromText, ...e }));
    const i = normalized.indexOf(starts[0]);
    handleOrcaWorkerStart(starts[0], i > 0 ? normalized[i - 1] : null, heredocs, event, { bank, cwd, env, cli }, entries, assignments, true);
    return;
  }
  if (hook === 'SubagentStart') return handleSubagentStart(event, { bank, cwd, env, cli });
  if (hook === 'Stop' || hook === 'SubagentStop') {
    if (event.agent_id) return handleSubagentStop(event, { bank, cwd, env, cli });
    return handleSessionStop(event, { bank, cwd, env, cli });
  }
}

/** @param {string[]} args @returns {{ ok: true, cli: string } | { ok: false, error: string }} */
function parseHookArgs(args) {
  let cli = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--cli') {
      const v = args[i + 1];
      if (v === undefined || !v || v.startsWith('--')) return { ok: false, error: '--cli needs a value' };
      cli = v;
      i++;
    } else if (a.startsWith('--cli=')) {
      const v = a.slice(6);
      if (!v) return { ok: false, error: '--cli needs a value' };
      cli = v;
    } else {
      return { ok: false, error: `unknown argument ${a}` };
    }
  }
  return { ok: true, cli };
}

/** @param {string[]} [args] @param {{ bank?: string, env?: NodeJS.ProcessEnv, readInput?: () => string }} [opts] */
export function ledgerHookMain(args = [], { bank = BANK, env = process.env, readInput = readStdin } = {}) {
  const parsed = parseHookArgs(args);
  if (!parsed.ok) { console.error(usageError('ledger-hook', `bank: ledger-hook: ${/** @type {{ ok: false, error: string }} */ (parsed).error}`)); return 2; }
  try {
    const raw = readInput();
    if (!raw || !raw.trim()) return 0;
    const event = JSON.parse(raw);
    processLedgerHook(event, { cli: parsed.cli, bank, env });
  } catch {}
  return 0;
}
