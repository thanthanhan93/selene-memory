// Ledger subagent handlers: record subagent start, dispatch, stop and role rows.
import { readdirSync } from 'node:fs';
import { branch, project } from '../../infra/git.ts';
import { appendAction, GENERIC_ROLE, readActions, withLedgerLock } from '../../entity/action-ledger.ts';
import { bdir, claimedBy } from '../../entity/backlog.ts';
import { botRoleFromCwd, isValidHandle, markWorkerSession, orcaTerminalHandle, parseLeadKickoff, readRoleEntry, readSessionHandle, readSessionRoles, roleFromSpec, roleMode, writeRoleEntry } from '../../entity/role-map.ts';
import { isReview, parseReportFields, reviewRow, sameReviewReport } from './ledger-report.ts';

const GENERIC_WORKER_TYPES = new Set(['poteto-agent']);
/** @param {unknown} role */
const isRefinableRole = role => role === '?' || role === GENERIC_ROLE || GENERIC_WORKER_TYPES.has(/** @type {string} */ (role));
const AGENT_TYPE_ROLES = /** @type {Record<string, string>} */ ({
  'thermo-nuclear-code-quality-review-subagent': 'reviewer',
  'thermo-nuclear-review-subagent': 'reviewer',
});

type HookCtx = { bank: string; cwd: string; env: NodeJS.ProcessEnv; cli: string };

/** @param {unknown} raw */
function normalizeRole(raw) {
  const clean = String(raw ?? '').replace(/^(?:luna-bank|pstack):/, '').trim().toLowerCase();
  if (!clean) return '?';
  if (roleMode(clean)) return clean;
  return AGENT_TYPE_ROLES[clean] || GENERIC_ROLE;
}

/** Item claimed by a branch; '' when the project or branch is unknown.
 * @param {string} proj @param {string | undefined} br @param {string} bank */
export const claimedItem = (proj, br, bank) => (proj && br && br !== '?' && br !== 'HEAD' ? claimedBy(proj, br, bank) : '');

/** Item the event's terminal is registered with, the terminal found by session id when no handle is given; '' when none.
 * @param {string} handle @param {string} session @param {string} bank */
export function terminalItem(handle, session, bank) {
  const terminal = handle || (session ? readSessionHandle(session, bank) : '');
  return (terminal ? readRoleEntry(terminal, bank)?.item : '') || '';
}

/** Item for a dispatch: claim of the target worktree branch, else of the dispatcher's own branch, else the one open item id named in the spec.
 * @param {string} proj @param {string} bank @param {string} targetBranch @param {string} cwd @param {string} specText */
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

/** @param {Record<string, any>} event @param {HookCtx} ctx */
export function handleSubagentStart(event: Record<string, any>, { bank, cwd, env, cli }: HookCtx) {
  const childSession = event.agent_id || null;
  let role = normalizeRole(event.agent_type);
  if (isRefinableRole(role)) {
    const fromPrompt = roleFromSpec(event.prompt);
    if (fromPrompt !== '?') role = fromPrompt;
  }
  const model = event.model ? String(event.model) : 'inherit';
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(event.prompt ?? '')) : '';
  const detail = `via=subagent role=${role} model=${model} effort=- child=${childSession || '-'}`;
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
export function handleSubagentDispatch(event: Record<string, any>, { bank, cwd, env, cli }: HookCtx) {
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
  const model = requestedModel || resolvedModel || 'inherit';
  const effort = input.effort ? String(input.effort) : null;
  const proj = project(cwd);
  const br = branch(cwd) || '';
  const item = proj ? dispatchItem(proj, bank, br, cwd, String(input.prompt ?? '')) : '';
  const detail = `via=subagent role=${role} model=${model} effort=${effort || '-'} child=${childSession || '-'}`;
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
export function handleSubagentStop(event: Record<string, any>, { bank, cwd, env, cli }: HookCtx) {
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
        reviewRow({
          project: proj,
          branch: br,
          cli,
          session: event.session_id || '',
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
    }
  }, { bank });
}

/** @param {Record<string, any>} event @param {HookCtx} ctx */
export function handleLeadPrompt(event: Record<string, any>, { bank, cwd, env, cli }: HookCtx) {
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
      const err = /** @type {Error} */ (e);
      console.error(`bank: ledger-hook: writeRoleEntry: ${err.message}`);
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

/** @param {Record<string, any>} event @param {HookCtx} ctx */
export function handleSessionStop(event: Record<string, any>, { bank, cwd, env, cli }: HookCtx) {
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
