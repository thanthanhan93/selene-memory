// Group report: builds learn metrics from proposals, incidents, events and receipts.
import { BANK } from '../../infra/roots.mjs';
import { usageError } from '../../infra/help.mjs';
import { listAllProposals } from '../../entity/learn-proposals.mjs';
import { readIncidents, summarizeIncidents } from '../../entity/learn-incidents.mjs';
import { readEventsState } from '../../entity/owner-events.mjs';
import { countReceipts } from '../../entity/learn-receipt.mjs';

const REPORT_USAGE = 'usage: bank group report [--group <name>] [--since <iso|Nd|Nh>] [--now <iso>] [--json]';

/** @param {string} value @param {number} nowMs */
function parseSince(value, nowMs) {
  let m = /^(\d+)d$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 86400000;
  m = /^(\d+)h$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 3600000;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** @param {string[]} args */
function parseReportArgs(args) {
  let group = '';
  let since;
  let nowMs;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--group') {
      if (i + 1 >= args.length) return { error: 'bank: group report: --group needs a name' };
      group = args[++i];
    } else if (a === '--since') {
      if (i + 1 >= args.length) return { error: 'bank: group report: --since needs a value' };
      since = args[++i];
    } else if (a === '--now') {
      if (i + 1 >= args.length) return { error: 'bank: group report: --now needs an ISO time' };
      const t = Date.parse(args[++i]);
      if (!Number.isFinite(t)) return { error: 'bank: group report: invalid --now' };
      nowMs = t;
    } else if (a === '--json') {
      json = true;
    } else {
      return { error: `bank: group report: unknown argument ${a}` };
    }
  }
  return { group, since, nowMs, json };
}

/** @param {Record<string, any>} p @param {string} group */
function proposalMatchesGroup(p, group) {
  if (!group) return true;
  const prefix = `groups/${group}/`;
  return Array.isArray(p?.targets) && p.targets.some(t => (
    t?.group === group || String(t?.target ?? '').startsWith(prefix)
  ));
}

/** @param {Record<string, any>} p */
function proposalCreatedMs(p) {
  const at = typeof p?.createdAt === 'string' ? Date.parse(p.createdAt) : NaN;
  if (Number.isFinite(at)) return at;
  const dayMs = typeof p?.day === 'string' ? Date.parse(`${p.day}T00:00:00.000Z`) : NaN;
  return Number.isFinite(dayMs) ? dayMs : null;
}

/** @param {Record<string, any>} p @param {number | null} createdMs */
function proposalDecidedMs(p, createdMs) {
  const at = typeof p?.decision?.at === 'string' ? Date.parse(p.decision.at) : NaN;
  return Number.isFinite(at) ? at : createdMs;
}

/**
 * Pure local summary builder for learning proposals, correction incidents, and source coverage.
 * Contains no raw owner messages, replies, or paths identifying people.
 * @param {{
 *   proposals?: Array<Record<string, any>>,
 *   incidents?: Array<Record<string, any>>,
 *   eventsState?: { events?: Record<string, any> },
 *   receiptsCount?: number,
 *   group?: string,
 *   sinceMs?: number,
 *   nowMs?: number,
 *   opportunities?: number,
 *   baseline?: { opportunities?: number, corrections?: number, confirmedViolations?: number } | null,
 * }} input
 */
export function buildLearnReport({
  proposals = [],
  incidents = [],
  eventsState = { events: {} },
  receiptsCount = 0,
  group = '',
  sinceMs,
  nowMs = Date.now(),
  opportunities = 0,
  baseline = null,
} = {}) {
  const groupProposals = proposals.filter(p => proposalMatchesGroup(p, group));
  let newCount = 0;
  let waitingCount = 0;
  let decidedCount = 0;
  let acceptedCount = 0;
  let rejectedCount = 0;
  let failedCount = 0;
  let oldestPendingMs = null;
  let oldestPendingAt = null;

  for (const p of groupProposals) {
    const status = p?.decision?.status ?? 'waiting';
    const createdMs = proposalCreatedMs(p);
    const decidedMs = proposalDecidedMs(p, createdMs);
    const createdInWindow = sinceMs === undefined || (createdMs !== null && createdMs >= sinceMs && createdMs <= nowMs);
    const decidedInWindow = sinceMs === undefined || (decidedMs !== null && decidedMs >= sinceMs && decidedMs <= nowMs);
    if (createdInWindow) newCount++;
    if (status === 'waiting') {
      waitingCount++;
      const hasCreatedAt = typeof p?.createdAt === 'string' && Number.isFinite(Date.parse(p.createdAt));
      const pendingMs = hasCreatedAt ? createdMs : (decidedMs ?? createdMs);
      if (pendingMs !== null && (oldestPendingMs === null || pendingMs < oldestPendingMs)) {
        oldestPendingMs = pendingMs;
        oldestPendingAt = hasCreatedAt
          ? p.createdAt
          : (typeof p?.decision?.at === 'string' ? p.decision.at : new Date(pendingMs).toISOString());
      }
      continue;
    }
    if (!decidedInWindow) continue;
    decidedCount++;
    if (status === 'accepted') acceptedCount++;
    else if (status === 'rejected') rejectedCount++;
    else if (status === 'failed') failedCount++;
  }

  const oldestPendingAgeMs = oldestPendingMs === null ? null : Math.max(0, nowMs - oldestPendingMs);
  const oldestPendingAgeDays = oldestPendingAgeMs === null ? null : Math.floor(oldestPendingAgeMs / 86400000);

  const filteredIncidents = (incidents ?? []).filter(inc => {
    if (!inc || typeof inc !== 'object') return false;
    if (group && inc.group !== group) return false;
    if (sinceMs !== undefined) {
      const evMs = Date.parse(String(inc.eventAt ?? ''));
      if (!Number.isFinite(evMs) || evMs < sinceMs || evMs > nowMs) return false;
    }
    return true;
  });
  const incSummary = summarizeIncidents(filteredIncidents);
  const safeOpps = Number.isFinite(opportunities) && opportunities > 0 ? opportunities : 0;

  let errorStatus = 'no_opportunities';
  if (safeOpps > 0) {
    errorStatus = (incSummary.corrections === 0 && incSummary.confirmedViolations === 0)
      ? 'no_observed_errors'
      : 'errors_observed';
  }

  const baseOpps = Number.isFinite(baseline?.opportunities) && /** @type {number} */ (baseline?.opportunities) > 0
    ? /** @type {number} */ (baseline?.opportunities)
    : 0;
  let improvement = { comparable: false, status: 'insufficient_denominator', delta: null };
  if (safeOpps > 0 && baseOpps > 0) {
    const useConfirmed = baseline?.confirmedViolations !== undefined;
    const baseErrors = Number(useConfirmed ? baseline.confirmedViolations : (baseline?.corrections ?? 0));
    const curErrors = useConfirmed ? incSummary.confirmedViolations : incSummary.corrections;
    improvement = {
      comparable: true,
      status: 'compared',
      delta: (curErrors / safeOpps) - (baseErrors / baseOpps),
    };
  }

  const sources = { claude: 0, opencode: 0, agy: 0, inbox: 0 };
  let eventsSeen = 0;
  for (const [sourceId, entry] of Object.entries(eventsState?.events ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (group) {
      const groupEntry = entry.groups?.[group];
      if (!groupEntry) continue;
      if (sinceMs !== undefined) {
        const gMs = Date.parse(String(groupEntry.at ?? ''));
        if (Number.isFinite(gMs) && (gMs < sinceMs || gMs > nowMs)) continue;
      }
    } else if (sinceMs !== undefined) {
      const timestamps = Object.values(entry.groups ?? {})
        .map(g => Date.parse(String(g?.at ?? '')))
        .filter(Number.isFinite);
      if (timestamps.length > 0 && !timestamps.some(t => t >= sinceMs && t <= nowMs)) continue;
    }
    eventsSeen++;
    const prefix = sourceId.split(':', 1)[0];
    if (prefix === 'claude' || prefix === 'opencode' || prefix === 'agy' || prefix === 'inbox') {
      sources[prefix]++;
    }
  }

  return {
    ...(group ? { group } : {}),
    now: new Date(nowMs).toISOString(),
    ...(sinceMs !== undefined ? { since: new Date(sinceMs).toISOString() } : {}),
    proposals: {
      newCount,
      waitingCount,
      decidedCount,
      acceptedCount,
      rejectedCount,
      failedCount,
      oldestPendingAt,
      oldestPendingAgeMs,
      oldestPendingAgeDays,
    },
    incidents: {
      corrections: incSummary.corrections,
      confirmedViolations: incSummary.confirmedViolations,
      unresolvedCauses: incSummary.unresolvedCauses,
      opportunities: safeOpps,
      byLesson: incSummary.byLesson,
    },
    errorStatus,
    improvement,
    sourceCoverage: {
      sources,
      eventsSeen,
      receiptsCount: Number.isFinite(receiptsCount) && receiptsCount > 0 ? receiptsCount : 0,
    },
  };
}

/** @param {ReturnType<typeof buildLearnReport>} report */
function formatLearnReport(report) {
  const p = report.proposals;
  const i = report.incidents;
  const s = report.sourceCoverage;
  const lines = [
    `# Group learn report${report.group ? ` (${report.group})` : ''}`,
    `Proposals: new=${p.newCount} waiting=${p.waitingCount} decided=${p.decidedCount} (accepted=${p.acceptedCount} rejected=${p.rejectedCount} failed=${p.failedCount})`,
    `Oldest pending: ${p.oldestPendingAt ? `${p.oldestPendingAt} (${p.oldestPendingAgeDays}d)` : 'none'}`,
    `Incidents: corrections=${i.corrections} confirmedViolations=${i.confirmedViolations} unresolvedCauses=${i.unresolvedCauses} opportunities=${i.opportunities}`,
    `Error status: ${report.errorStatus}`,
    `Improvement: ${report.improvement.status}${report.improvement.comparable ? ` (delta=${report.improvement.delta})` : ''}`,
    `Sources: claude=${s.sources.claude} opencode=${s.sources.opencode} agy=${s.sources.agy} inbox=${s.sources.inbox} eventsSeen=${s.eventsSeen} receipts=${s.receiptsCount}`,
  ];
  return lines.join('\n');
}

/** @param {string[]} [args] @param {{ bank?: string, out?: (s: string) => void }} [opts] */
export function runReport(args = [], { bank = BANK, out = s => console.log(s) } = {}) {
  const parsed = parseReportArgs(args);
  if (parsed.error) { console.error(usageError('group', `${parsed.error}\n${REPORT_USAGE}`)); return 2; }
  const nowMs = parsed.nowMs ?? Date.now();
  let sinceMs;
  if (parsed.since !== undefined) {
    const t = parseSince(parsed.since, nowMs);
    if (t === null) { console.error(usageError('group', `bank: group report: invalid --since ${parsed.since}\n${REPORT_USAGE}`)); return 2; }
    sinceMs = t;
  }
  try {
    const report = buildLearnReport({
      proposals: listAllProposals({ bank }),
      incidents: readIncidents(bank, { group: parsed.group || undefined }),
      eventsState: readEventsState(bank),
      receiptsCount: countReceipts(bank),
      group: parsed.group,
      sinceMs,
      nowMs,
    });
    out(parsed.json ? JSON.stringify(report) : formatLearnReport(report));
    return 0;
  } catch (e) {
    console.error(`bank: group report: ${/** @type {Error} */ (e).message}`);
    return 1;
  }
}
