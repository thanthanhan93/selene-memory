// Ledger Orca handlers: record Orca agent launches, worker starts, worker done and PR opens.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { branch, project } from '../../infra/git.mjs';
import { orcaJson } from '../../infra/orca.mjs';
import { appendAction, readActions, withLedgerLock } from '../../entity/action-ledger.mjs';
import { isProjectName } from '../../entity/project.mjs';
import { isValidHandle, orcaTerminalHandle, readLaunchEntry, readRoleEntry, roleFromSpec, roleMode, writeLaunchEntry, writeRoleEntry } from '../../entity/role-map.mjs';
import { hasFlag, readFlag, resolveToken } from '../../infra/shell-parse.mjs';
import { hasVerdict, isReview, parseReportFields, reviewRow, sameReviewReport } from './ledger-report.mjs';
import { claimedItem, dispatchItem, terminalItem } from './ledger-subagent.mjs';

const CLI_MAP = { antigravity: 'agy', claude: 'claude', opencode: 'opencode', agy: 'agy' };

/** @typedef {{ bank: string, cwd: string, env: NodeJS.ProcessEnv, cli: string }} HookCtx */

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
export function parseOrcaWorkerStartOutputs(resp) {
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
export function startFailureFromText(resp) {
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

/** An agent or model flag value with same-command variables resolved; '' when the value still names a variable, so it is never persisted as cli or model.
 * @param {string[]} tokens @param {string} name @param {Record<string, string>} assignments */
const readCliFlag = (tokens, name, assignments) => {
  const v = resolveToken(readFlag(tokens, name), assignments);
  return v.includes('$') ? '' : v;
};

/** The orca CLI a segment's first token names: literal `orca`, `${ORCA_CLI_COMMAND:-orca}`, or a tracked variable holding either.
 * @param {{ tokens: string[] }} seg @param {Record<string, string>} assignments */
export const isOrcaCli = (seg, assignments) => resolveToken(seg.tokens[0], assignments) === 'orca';

/** Records a terminal launch for the later `worker-start --terminal`: cli, model and worktree of the launched agent, keyed by the reply's terminal handle. Writes no ledger row.
 * @param {string[]} tokens @param {Record<string, any>} event @param {HookCtx} ctx @param {Record<string, string>} assignments */
export function handleOrcaAgentLaunch(tokens, event, { bank, cwd }, assignments) {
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
export function handleOrcaWorkerStart(seg, prevSeg, heredocs, event, { bank, cwd, env, cli }, dispatches, assignments, failed = false) {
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
export function handleOrcaWorkerDone(tokens, event, { bank, cwd, env, cli }) {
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
        reviewRow({
          project: proj,
          branch: br,
          cli,
          session: event.session_id || '',
          actor: from,
          role,
          item,
          report,
          detailPrefix: `dispatch=${dispatchId || '-'}`,
          via: 'orca',
          childSession: event.session_id || null,
          dispatchId,
        }),
        { bank, cwd, env },
      );
    }
  }, { bank });
}

/** @param {string[]} tokens @param {Record<string, any>} event @param {HookCtx} ctx */
export function handlePrOpen(tokens, event, { bank, cwd, env, cli }) {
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
