// Ledger subagent handlers: record subagent start, dispatch, stop and role rows.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { branch, project } from '../../infra/git.ts';
import { appendAction, GENERIC_ROLE, readActions, updateAction, withLedgerLock } from '../../entity/action-ledger.ts';
import { bdir, claimedBy } from '../../entity/backlog.ts';
import { cacheRoot, initCacheDir } from '../../entity/cache.ts';
import { botRoleFromCwd, isValidHandle, markWorkerSession, orcaTerminalHandle, parseLeadKickoff, readRoleEntry, readSessionHandle, readSessionRoles, roleFromSpec, roleMode, writeRoleEntry } from '../../entity/role-map.ts';
import { isRecord, tryJson, writeJson } from '../../infra/util.ts';
import { hasVerdict, isReview, parseReportFields, reviewRow, sameReviewReport } from './ledger-report.ts';

const GENERIC_WORKER_TYPES = new Set(['poteto-agent']);
const isRefinableRole = (role: unknown) => role === '?' || role === GENERIC_ROLE || (typeof role === 'string' && GENERIC_WORKER_TYPES.has(role));
const AGENT_TYPE_ROLES: Record<string, string> = {
  'thermo-nuclear-code-quality-review-subagent': 'reviewer',
  'thermo-nuclear-review-subagent': 'reviewer',
};

type HookCtx = { bank: string; cwd: string; env: NodeJS.ProcessEnv; cli: string };
type LedgerRow = { cli: string; session: string; actor: string; action: string; role: string; item: string; meta?: Record<string, unknown> };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === 'string' && value) return value;
  return null;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeRole(raw: unknown) {
  const clean = String(raw ?? '').replace(/^(?:luna-bank|pstack):/, '').trim().toLowerCase();
  if (!clean) return '?';
  if (roleMode(clean)) return clean;
  return AGENT_TYPE_ROLES[clean] || GENERIC_ROLE;
}

/** Item claimed by a branch; '' when the project or branch is unknown. */
export const claimedItem = (proj: string, br: string | undefined, bank: string) => (proj && br && br !== '?' && br !== 'HEAD' ? claimedBy(proj, br, bank) : '');

/** Item the event's terminal is registered with, the terminal found by session id when no handle is given; '' when none. */
export function terminalItem(handle: string, session: string, bank: string) {
  const terminal = handle || (session ? readSessionHandle(session, bank) : '');
  return (terminal ? readRoleEntry(terminal, bank)?.item : '') || '';
}

/** Item for a dispatch: claim of the target worktree branch, else of the dispatcher's own branch, else the one open item id named in the spec. */
export function dispatchItem(proj: string, bank: string, targetBranch: string | undefined, cwd: string, specText: string): string {
  if (!proj) return '';
  const direct = claimedItem(proj, targetBranch, bank) || (project(cwd) === proj ? claimedItem(proj, branch(cwd), bank) : '');
  if (direct) return direct;
  let ids: Set<string>;
  try { ids = new Set(readdirSync(bdir(proj, bank)).filter(f => f.endsWith('.md') && f !== 'README.md').map(f => f.slice(0, -3))); } catch { return ''; }
  const tokens = (specText.match(/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/g) || []).map(w => w.replace(/\.md$/, ''));
  const named = new Set(tokens.filter(w => ids.has(w)));
  if (named.size === 1) return [...named][0];
  if (named.size > 1) return '';
  const keyMatched = new Set<string>();
  for (const t of tokens) {
    if (!/^[A-Za-z]+-\d+$/.test(t)) continue;
    const low = t.toLowerCase();
    const hits = [...ids].filter(id => id === low || id.startsWith(`${low}-`));
    if (hits.length === 1) keyMatched.add(hits[0]);
  }
  return keyMatched.size === 1 ? [...keyMatched][0] : '';
}

const dispatchRecorded = (rows: LedgerRow[], cli: string, childSession: string) => childSession !== ''
  && rows.some(r => r.action === 'dispatch' && r.cli === cli && r.meta?.child_session === childSession);

type PendingStop = { session: string; item: string; status: string; report: ReturnType<typeof parseReportFields> };

const pendingStopDir = (bank: string) => join(cacheRoot(bank), 'subagent-stops');
const pendingStopPath = (cli: string, child: string, bank: string) => join(pendingStopDir(bank), `${cli.replace(/[^A-Za-z0-9_-]/g, '_')}-${Buffer.from(child).toString('hex')}.json`);

function writePendingStop(cli: string, child: string, record: PendingStop, bank: string) {
  initCacheDir(bank);
  writeJson(pendingStopPath(cli, child, bank), record);
}

function readPendingStop(cli: string, child: string, bank: string): PendingStop | null {
  if (!child) return null;
  const v = tryJson(pendingStopPath(cli, child, bank));
  if (!isRecord(v) || !isRecord(v.report)) return null;
  const text = (key: string) => (typeof v[key] === 'string' ? String(v[key]) : '');
  const r = v.report;
  const optStr = (val: unknown) => (typeof val === 'string' ? val : null);
  const optRec = (val: unknown) => (isRecord(val) ? val as Record<string, number> : null);
  return {
    session: text('session'),
    item: text('item'),
    status: text('status') || 'stopped',
    report: {
      commit: optStr(r.commit),
      tests: optStr(r.tests),
      verdict: optStr(r.verdict),
      verdict_raw: optStr(r.verdict_raw),
      range: optStr(r.range),
      findings: optRec(r.findings),
      findings_by_kind: optRec(r.findings_by_kind),
    },
  };
}

function clearPendingStop(cli: string, child: string, bank: string) {
  if (!child) return;
  try { rmSync(pendingStopPath(cli, child, bank), { force: true }); } catch {}
}

export function handleSubagentStart(event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  const childSession = firstString(event.agent_id) || '';
  let role = normalizeRole(event.agent_type);
  if (isRefinableRole(role)) {
    const fromPrompt = roleFromSpec(event.prompt);
    if (fromPrompt !== '?') role = fromPrompt;
  }
  const model = event.model ? String(event.model) : 'inherit';
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(event.prompt ?? '')) : '';
  const session = stringField(event.session_id);
  withLedgerLock(proj, () => {
    if (dispatchRecorded(readActions({ project: proj, bank }), cli, childSession)) return;
    appendAction(
      {
        action: 'dispatch',
        cli,
        session,
        role,
        ...(item ? { item } : {}),
        detail: `via=subagent role=${role} model=${model} effort=- child=${childSession || '-'}`,
        meta: { via: 'subagent', model, effort: null, child_session: childSession, dispatch_id: null },
      },
      { bank, cwd, env },
    );
  }, { bank });
}

export function handleSubagentDispatch(event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  const input = asRecord(event.tool_input) ?? {};
  const resp = asRecord(event.tool_response) ?? {};
  const childSession = firstString(resp.agentId, resp.sessionID, asRecord(resp.metadata)?.sessionID, asRecord(resp.output)?.sessionID);
  const rawType = input.subagent_type ?? input.type_name ?? input.agent ?? input.role ?? '';
  let role = normalizeRole(rawType);
  if (isRefinableRole(role)) {
    const fromPrompt = roleFromSpec(input.prompt);
    if (fromPrompt !== '?') role = fromPrompt;
  }
  const requestedModel = input.model ? String(input.model) : null;
  const resolvedModel = resp.resolvedModel ? String(resp.resolvedModel) : null;
  const model = requestedModel || resolvedModel || 'inherit';
  const effort = input.effort ? String(input.effort) : null;
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(input.prompt ?? '')) : '';
  const session = stringField(event.session_id);
  withLedgerLock(proj, () => {
    const rows = readActions({ project: proj, bank });
    if (!childSession || !dispatchRecorded(rows, cli, childSession)) {
      appendAction(
        {
          action: 'dispatch',
          cli,
          session,
          role,
          ...(item ? { item } : {}),
          detail: `via=subagent role=${role} model=${model} effort=${effort || '-'} child=${childSession || '-'}`,
          meta: { via: 'subagent', model, ...(resolvedModel ? { resolved_model: resolvedModel } : {}), effort, child_session: childSession, dispatch_id: null },
        },
        { bank, cwd, env },
      );
      return;
    }

    let mergedRole = role;
    let mergedItem = item;
    updateAction(
      proj,
      r => r.action === 'dispatch' && r.cli === cli && r.meta?.child_session === childSession,
      r => {
        const meta = { ...(r.meta ?? {}) };
        let changed = false;
        let nextRole = r.role;
        if (isRefinableRole(r.role) && role !== '?' && !isRefinableRole(role)) {
          nextRole = role;
          changed = true;
        }
        const existingModel = typeof meta.model === 'string' && meta.model ? meta.model : 'inherit';
        let nextModel = existingModel;
        if (existingModel === 'inherit' && model !== 'inherit') {
          nextModel = model;
          meta.model = model;
          changed = true;
        }
        if (!meta.resolved_model && resolvedModel) {
          meta.resolved_model = resolvedModel;
          changed = true;
        }
        if ((meta.effort === null || meta.effort === undefined || meta.effort === '') && effort) {
          meta.effort = effort;
          changed = true;
        }
        let nextItem = r.item;
        if (!r.item && item) {
          nextItem = item;
          changed = true;
        }
        let nextSession = r.session;
        if (!r.session && session) {
          nextSession = session;
          changed = true;
        }
        mergedRole = nextRole;
        mergedItem = nextItem;
        if (!changed) return null;
        const nextEffort = typeof meta.effort === 'string' && meta.effort ? meta.effort : '-';
        return {
          ...r,
          role: nextRole,
          item: nextItem,
          session: nextSession,
          detail: `via=subagent role=${nextRole} model=${nextModel} effort=${nextEffort} child=${childSession}`,
          meta,
        };
      },
      { bank },
    );

    if (!isRefinableRole(mergedRole)) {
      updateAction(
        proj,
        r => r.action === 'unit:done' && r.cli === cli && r.meta?.via === 'subagent' && r.meta?.child_session === childSession,
        r => {
          let changed = false;
          let nextRole = r.role;
          if (isRefinableRole(r.role)) {
            nextRole = mergedRole;
            changed = true;
          }
          let nextItem = r.item;
          if (!r.item && mergedItem) {
            nextItem = mergedItem;
            changed = true;
          }
          if (!changed) return null;
          const status = typeof r.meta?.status === 'string' && r.meta.status ? r.meta.status : 'stopped';
          const commit = typeof r.meta?.commit === 'string' && r.meta.commit ? r.meta.commit : null;
          return {
            ...r,
            role: nextRole,
            item: nextItem,
            detail: `child=${childSession} role=${nextRole} status=${status}${commit ? ` commit=${commit}` : ''}`,
          };
        },
        { bank },
      );

      const pendingStop = readPendingStop(cli, childSession, bank);
      if (pendingStop) {
        const latestReview = rows.filter(r => r.action === 'review' && r.cli === cli && r.meta?.via === 'subagent' && r.meta?.child_session === childSession).at(-1);
        const repeatsLatestReview = latestReview !== undefined && sameReviewReport(latestReview.meta, pendingStop.report);
        if (isReview(mergedRole, pendingStop.report) && !repeatsLatestReview) {
          appendAction(
            reviewRow({
              project: proj,
              branch: br,
              cli,
              session: pendingStop.session || session,
              role: mergedRole,
              item: pendingStop.item || mergedItem || item,
              report: pendingStop.report,
              detailPrefix: `child=${childSession}`,
              via: 'subagent',
              childSession,
              dispatchId: null,
            }),
            { bank, cwd, env },
          );
        }
        clearPendingStop(cli, childSession, bank);
      }
    }
  }, { bank });
}

function findUnmatchedSubagent(arr: LedgerRow[], cli: string, session: string, actor: string) {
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

function matchSubagentDispatch(rows: LedgerRow[], { cli, actor, childSession, session }: { cli: string; actor: string; childSession: string | null; session?: string }) {
  if (childSession) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.action === 'dispatch' && r.meta?.via === 'subagent' && r.meta?.child_session === childSession) return r;
    }
  }
  if (!session && (!actor || actor === '?')) return null;
  const dispatchedChildIds = new Set<string>();
  const unmatched: LedgerRow[] = [];
  const stoppedChildren = new Set<string>();
  for (const r of rows) {
    if (r.action === 'dispatch' && r.meta?.via === 'subagent') {
      const cs = typeof r.meta.child_session === 'string' ? r.meta.child_session : '';
      if (cs) dispatchedChildIds.add(cs);
      else unmatched.push(r);
    } else if (r.action === 'unit:done' && r.meta?.via === 'subagent') {
      const cs = typeof r.meta.child_session === 'string' ? r.meta.child_session : '';
      if (cs) {
        const key = `${r.cli}\0${cs}`;
        if (stoppedChildren.has(key)) continue;
        stoppedChildren.add(key);
      }
      if (cs && dispatchedChildIds.has(cs)) continue;
      const idx = findUnmatchedSubagent(unmatched, r.cli, r.session || '', r.actor || '');
      if (idx !== -1) unmatched.splice(idx, 1);
    }
  }
  const idx = findUnmatchedSubagent(unmatched, cli, session || '', actor);
  return idx !== -1 ? unmatched[idx] : null;
}

export function handleSubagentStop(event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  const childSession = firstString(event.agent_id);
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
    const promptRole = roleFromSpec(event.prompt);
    let role = promptRole !== '?' ? promptRole : (first ? first.role : normalizeRole(event.agent_type));
    if (promptRole === '?') {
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
    }
    const item = (first ? first.item : claimed || matched?.item) || fallbackItem;
    if (matched) {
      appendAction(
        {
          action: 'unit:done',
          project: proj,
          branch: br || '?',
          cli,
          session: stringField(event.session_id),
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
        reviewRow({
          project: proj,
          branch: br,
          cli,
          session: stringField(event.session_id),
          role,
          item,
          report,
          detailPrefix: `child=${childSession || '-'}`,
          via: 'subagent',
          childSession,
          dispatchId: null,
        }),
        { bank, cwd, env },
      );
    } else if (childSession && isRefinableRole(role) && hasVerdict(report)) {
      writePendingStop(cli, childSession, { session: stringField(event.session_id), item, status, report }, bank);
    }
  }, { bank });
}

export function handleLeadPrompt(event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
  if (parseLeadKickoff(event.prompt) === null) return;
  const prompt = String(event.prompt ?? '');
  const session = String(event.session_id || event.conversationId || '');
  const terminal = String(event.actor || orcaTerminalHandle(env) || (session ? readSessionHandle(session, bank) : '') || '');
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, prompt) : '';
  if (isValidHandle(terminal)) {
    const existing = readRoleEntry(terminal, bank);
    const roleItem = item || existing?.item || '';
    try { writeRoleEntry(terminal, 'lead', { bank, ...(roleItem ? { item: roleItem } : {}) }); } catch (e) {
      console.error(`bank: ledger-hook: writeRoleEntry: ${(e as Error).message}`);
    }
  }
  if (session) markWorkerSession(session, bank, 'lead');
  withLedgerLock(proj, () => {
    const rows = readActions({ project: proj, bank });
    const duplicate = rows.some(r => r.action === 'lead' && r.cli === cli
      && ((session && r.session === session) || (terminal && r.actor === terminal)));
    if (duplicate) return;
    appendAction({
      action: 'lead',
      project: proj,
      branch: br || '?',
      cli,
      session,
      ...(terminal ? { actor: terminal } : {}),
      role: 'lead',
      item,
      detail: 'via=prompt',
      meta: { via: 'prompt' },
    }, { bank, cwd, env });
  }, { bank });
}

export function handleSessionStop(event: Record<string, unknown>, { bank, cwd, env, cli }: HookCtx) {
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
  const report = parseReportFields(event.last_assistant_message);
  if (!isReview(role, report)) return;
  const br = branch(cwd);
  const item = claimedItem(proj, br, bank) || terminalItem(actor, sessionId, bank);
  withLedgerLock(proj, () => {
    const rows = readActions({ project: proj, bank });
    const latestReview = rows.filter(r => r.action === 'review' && r.cli === cli
      && (r.meta?.via === 'session' || r.meta?.via === 'orca')
      && String(r.session || '') === sessionId).at(-1);
    if (latestReview !== undefined && sameReviewReport(latestReview.meta, report)) return;
    appendAction(
      reviewRow({
        project: proj,
        branch: br,
        cli,
        session: sessionId,
        actor,
        role,
        item,
        report,
        detailPrefix: `session=${sessionId || '-'}`,
        via: 'session',
        childSession: null,
        dispatchId: null,
      }),
      { bank, cwd, env },
    );
  }, { bank });
}
