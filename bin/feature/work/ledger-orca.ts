// Ledger Orca handlers: record Orca agent launches, worker starts, worker done and PR opens.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { branch, project } from '../../infra/git.ts';
import { orcaJson } from '../../infra/orca.ts';
import { appendAction, readActions, withLedgerLock } from '../../entity/action-ledger.ts';
import { isProjectName } from '../../entity/project.ts';
import { isValidHandle, orcaTerminalHandle, readLaunchEntry, readRoleEntry, roleFromSpec, roleMode, writeLaunchEntry, writeRoleEntry } from '../../entity/role-map.ts';
import { hasFlag, readFlag, resolveToken } from '../../infra/shell-parse.ts';
import { hasVerdict, isReview, parseReportFields, reviewRow, sameReviewReport } from './ledger-report.ts';
import { claimedItem, dispatchItem, terminalItem } from './ledger-subagent.ts';

const CLI_MAP: Record<string, string> = { antigravity: 'agy', claude: 'claude', opencode: 'opencode', agy: 'agy' };

type HookCtx = { bank: string; cwd: string; env: NodeJS.ProcessEnv; cli: string };
type ShellSegment = { tokens: string[]; op?: string; heredocIdx: number };
type LedgerRow = { action: string; role: string; item: string; cli: string; session: string; meta?: Record<string, unknown> };
type LedgerEntryInput = { project?: string; action: string; cli: string; session: string; actor?: string; role: string; branch?: string; item?: string; detail: string; meta: Record<string, unknown> };

function recordedDispatchIds(rows: Array<{ action: string; meta?: Record<string, unknown> }>): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    const id = row.action === 'dispatch' ? row.meta?.dispatch_id : null;
    if (typeof id === 'string' && id) ids.add(id);
  }
  return ids;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function responseText(resp: unknown): string {
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    if (!Array.isArray(resp)) {
      const r = resp as Record<string, unknown>;
      if (typeof r.text === 'string') return r.text;
      if (typeof r.output === 'string') return r.output;
      if (typeof r.stdout === 'string') return r.stdout;
    }
    try { return JSON.stringify(resp); } catch { return ''; }
  }
  return '';
}

type StartEntry = { dispatchId: string; terminal: string | null; failedStage?: string; lastError?: string };

function extractStartEntry(obj: unknown): StartEntry | null {
  const rec = asRecord(obj);
  if (!rec) return null;
  const r = asRecord(rec.result) ?? rec;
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

export function parseOrcaWorkerStartOutputs(resp: unknown): StartEntry[] {
  const direct = extractStartEntry(resp);
  if (direct) return [direct];
  const text = responseText(resp);
  if (!text) return [];
  try {
    const parsed = extractStartEntry(JSON.parse(text));
    if (parsed) return [parsed];
  } catch {}
  const out: StartEntry[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: StartEntry | null = null;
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

function lookupOrcaWorker(dispatchId: string | null, env: NodeJS.ProcessEnv, { needSpec = false, taskCache }: { needSpec?: boolean; taskCache?: Map<string, { terminal: string | null; spec: string }> } = {}): { terminal: string | null; spec: string } {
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

function recoverDispatches(wtPath: string, proj: string, bank: string, env: NodeJS.ProcessEnv): Array<{ dispatchId: string; terminal: string | null }> {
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

/** Failure text of a failed worker-start: `error: start_failed: <stage>: <message>` when the JSON receipt lacks the fields. */
export function startFailureFromText(resp: unknown): { failedStage?: string; lastError?: string } {
  const m = responseText(resp).match(/^error: start_failed: (?:([a-z_]+): )?(.+)$/m);
  if (!m) return {};
  return { ...(m[1] ? { failedStage: m[1] } : {}), lastError: m[2].trim() };
}

/** Terminal handle a `orca agent launch` reply names: `outcome.handle` of the JSON receipt, direct or `result`-wrapped; '' when absent. */
function extractLaunchHandle(obj: unknown): string {
  const rec = asRecord(obj);
  if (!rec) return '';
  const r = asRecord(rec.result) ?? rec;
  const outcome = asRecord(r.outcome);
  const handle = typeof outcome?.handle === 'string' ? outcome.handle : '';
  return isValidHandle(handle) ? handle : '';
}

function launchHandleFromResponse(resp: unknown): string {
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

const readCliFlag = (tokens: string[], name: string, assignments: Record<string, string>) => {
  const v = resolveToken(readFlag(tokens, name), assignments);
  return v.includes('$') ? '' : v;
};

/** The orca CLI a segment's first token names: literal `orca`, `${ORCA_CLI_COMMAND:-orca}`, or a tracked variable holding either. */
export const isOrcaCli = (seg: { tokens: string[] }, assignments: Record<string, string>) => resolveToken(seg.tokens[0], assignments) === 'orca';

/** Records a terminal launch for the later `worker-start --terminal`: cli, model and worktree of the launched agent, keyed by the reply's terminal handle. Writes no ledger row. */
export function handleOrcaAgentLaunch(tokens: string[], event: Record<string, unknown>, { bank, cwd }: HookCtx, assignments: Record<string, string>) {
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

/** a failed launch: dedupe by dispatch id, never recover an id from worker-list */
export function handleOrcaWorkerStart(seg: ShellSegment, prevSeg: { heredocIdx: number } | null, heredocs: string[], event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx, dispatches: StartEntry[], assignments: Record<string, string>, failed = false) {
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
  const targetCli = CLI_MAP[rawAgent.toLowerCase()] || rawAgent || cli;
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
  const sessionId = typeof event.session_id === 'string' ? event.session_id : '';
  if (!dispatches.length && !failed) dispatches = recoverDispatches(wtPath, proj, bank, env);
  if (!dispatches.length) return;
  const baseItem = dispatchItem(proj, bank, br || '', cwd, specText);
  const needItemSpec = !baseItem && Boolean((specFile && specFile !== '-' && !specText) || specText.includes('$'));
  const taskCache = new Map<string, { terminal: string | null; spec: string }>();
  const pending: Array<{ dispatchId: string; row: LedgerEntryInput }> = [];
  for (const { dispatchId, terminal: parsedTerminal, failedStage, lastError } of dispatches) {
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
    pending.push({
      dispatchId,
      row: {
        action: 'dispatch',
        ...(proj ? { project: proj } : {}),
        cli: targetCli,
        session: sessionId,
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
    });
  }
  withLedgerLock(proj, () => {
    const recorded = recordedDispatchIds(readActions({ project: proj, bank }));
    for (const { dispatchId, row } of pending) {
      if (recorded.has(dispatchId)) continue;
      appendAction(row, { bank, cwd: targetDir, env });
      recorded.add(dispatchId);
    }
  }, { bank });
}

export function handleOrcaWorkerDone(tokens: string[], event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  if (readFlag(tokens, '--type') !== 'worker_done') return;
  const sessionId = typeof event.session_id === 'string' ? event.session_id : '';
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
  const findDispatch = (ledger: LedgerRow[]) => ledger.filter(r => r.action === 'dispatch' && r.meta?.dispatch_id === dispatchId).at(-1);
  const needsUnitDone = (ledger: LedgerRow[]) => findDispatch(ledger) !== undefined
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
  if (!item) item = terminalItem(handle, sessionId, bank);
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
          session: sessionId,
          ...(from ? { actor: from } : {}),
          ...(role ? { role } : {}),
          item,
          detail,
          meta: { via: 'orca', child_session: sessionId || null, dispatch_id: dispatchId, task_id: taskId, status: outcome, commit: report.commit, tests: report.tests },
        },
        { bank, cwd, env },
      );
    }
    const sessionReview = current.some(r => r.action === 'review' && r.cli === cli
      && r.meta?.via === 'session' && String(r.session || '') === sessionId
      && sameReviewReport(r.meta, report));
    const latestReview = current.filter(r => r.action === 'review' && r.meta?.dispatch_id === dispatchId).at(-1);
    const repeatsLatestReview = latestReview !== undefined && sameReviewReport(latestReview.meta, report);
    if (isReview(role, report) && !sessionReview && !repeatsLatestReview) {
      appendAction(
        reviewRow({
          project: proj,
          branch: br,
          cli,
          session: sessionId,
          actor: from,
          role,
          item,
          report,
          detailPrefix: `dispatch=${dispatchId || '-'}`,
          via: 'orca',
          childSession: sessionId || null,
          dispatchId,
        }),
        { bank, cwd, env },
      );
    }
  }, { bank });
}

export function handlePrOpen(tokens: string[], event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  if (hasFlag(tokens, '--dry-run') || hasFlag(tokens, '--help') || hasFlag(tokens, '-h')) return;
  const head = readFlag(tokens, '--head');
  const text = responseText(event.tool_response);
  const urlMatch = text.match(/https:\/\/[^\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
  const fallbackUrlMatch = !urlMatch ? text.match(/https:\/\/[^\s]+\/pull\/(\d+)/) : null;
  const prMatch = text.match(/\bPR\s*#?(\d+)\b/i);
  const pr = urlMatch
    ? Number(urlMatch[3])
    : fallbackUrlMatch
      ? Number(fallbackUrlMatch[1])
      : prMatch
        ? Number(prMatch[1])
        : null;
  if (pr === null) return;
  const url = urlMatch ? urlMatch[0] : (fallbackUrlMatch ? fallbackUrlMatch[0] : null);
  const repoName = urlMatch ? urlMatch[2].replace(/\.git$/, '') : '';
  const proj = !project(cwd) && repoName && isProjectName(repoName) ? repoName : '';
  const sessionId = typeof event.session_id === 'string' ? event.session_id : '';
  appendAction(
    {
      ...(proj ? { project: proj } : {}),
      action: 'pr:open',
      cli,
      session: sessionId,
      ...(head ? { branch: head } : {}),
      detail: `PR #${pr}${url ? ` ${url}` : ''}`,
      meta: { pr, url },
    },
    { bank, cwd, env },
  );
}
