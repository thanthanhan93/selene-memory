// Ledger report parsing: owns review verdicts, finding kinds and review ledger rows.
import { FINDING_KINDS } from '../../entity/action-ledger.mjs';

const REVIEWER_ROLES = new Set(['reviewer']);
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

/** @param {ReturnType<typeof parseReportFields>} report */
export const hasVerdict = report => Boolean(report.verdict || report.verdict_raw);

/** @param {unknown} role @param {ReturnType<typeof parseReportFields>} report */
export const isReview = (role, report) => REVIEWER_ROLES.has(/** @type {string} */ (role)) && hasVerdict(report);

/** @param {Record<string, any> | undefined} meta @param {ReturnType<typeof parseReportFields>} report */
export const sameReviewReport = (meta, report) => (meta?.verdict ?? null) === report.verdict
  && (meta?.verdict_raw ?? null) === (report.verdict === null ? report.verdict_raw : null)
  && (meta?.range ?? null) === report.range;

/** @typedef {{ project?: string, branch?: string, cli: string, session: string, actor?: string, role?: string, item: string, report: ReturnType<typeof parseReportFields>, detailPrefix: string, via: string, childSession: string | null, dispatchId: string | null }} ReviewRowInput */

/** @param {ReviewRowInput} input */
export function reviewRow({ project: proj, branch: br, cli, session, actor, role, item, report, detailPrefix, via, childSession, dispatchId }) {
  return {
    action: 'review',
    project: proj,
    branch: br || '?',
    cli,
    session,
    ...(actor ? { actor } : {}),
    role,
    item,
    detail: `${detailPrefix} verdict=${report.verdict || '-'} range=${report.range || '-'}`,
    meta: {
      via,
      child_session: childSession,
      dispatch_id: dispatchId,
      verdict: report.verdict,
      ...(report.verdict === null && report.verdict_raw ? { verdict_raw: report.verdict_raw } : {}),
      range: report.range,
      findings: report.findings,
      findings_by_kind: report.findings_by_kind,
    },
  };
}
