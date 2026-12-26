// Ledger report parsing: owns review verdicts, finding kinds and review ledger rows.
import { FINDING_KINDS } from '../../entity/action-ledger.ts';

const REVIEWER_ROLES = new Set(['reviewer']);
const VERDICT_MAP: Record<string, string> = {
  APPROVE: 'APPROVE',
  CHANGES: 'CHANGES',
  REJECT: 'REJECT',
  REQUEST_CHANGES: 'CHANGES',
  CHANGES_REQUESTED: 'CHANGES',
  PASS: 'APPROVE',
  ISSUES: 'CHANGES',
};
const FINDING_KIND_SET = new Set(FINDING_KINDS);
const SEVERITY_TAG_RE = /(?:^|[\s*])\[(critical|high|medium|low|nit)\](?:[ \t]*\[([^\s\]]+)\])?(?=[\s*:]|$)/gi;

export function parseReportFields(text: unknown) {
  const s = String(text ?? '').replace(/\\r\\n|\\n/g, '\n');
  const stripBold = (v: string) => v.trim().replace(/^\*{1,2}|\*{1,2}$/g, '').trim();
  const commitMatch = s.match(/^\*{0,2}COMMIT\*{0,2}:\*{0,2}\s*\*{0,2}([0-9a-f]{7,40})\b/mi);
  const testsMatch = s.match(/^\*{0,2}TESTS\*{0,2}:\*{0,2}\s*(.+)$/mi);
  const verdictMatch = s.match(/^\*{0,2}VERDICT\*{0,2}:\*{0,2}\s*(.+)$/mi);
  const reviewedMatch = s.match(/^\*{0,2}REVIEWED\*{0,2}:\*{0,2}\s*\*{0,2}([^\s*]+)/mi);
  const verdictRaw = verdictMatch ? stripBold(verdictMatch[1]) : null;
  const verdictToken = verdictRaw?.match(/^([A-Za-z_]+)\b/)?.[1]?.toUpperCase() || '';
  const verdict = Object.hasOwn(VERDICT_MAP, verdictToken) ? VERDICT_MAP[verdictToken] : null;
  const findings: Record<string, number> = {};
  const findingsByKind: Record<string, number> = {};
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

type ReportFields = ReturnType<typeof parseReportFields>;

export const hasVerdict = (report: ReportFields) => Boolean(report.verdict || report.verdict_raw);

export const isReview = (role: unknown, report: ReportFields) => typeof role === 'string' && REVIEWER_ROLES.has(role) && hasVerdict(report);

export const sameReviewReport = (meta: Record<string, unknown> | undefined, report: ReportFields) => (meta?.verdict ?? null) === report.verdict
  && (meta?.verdict_raw ?? null) === (report.verdict === null ? report.verdict_raw : null)
  && (meta?.range ?? null) === report.range;

type ReviewRowInput = { project?: string; branch?: string; cli: string; session: string; actor?: string; role?: string; item: string; report: ReportFields; detailPrefix: string; via: string; childSession: string | null; dispatchId: string | null };

export function reviewRow({ project: proj, branch: br, cli, session, actor, role, item, report, detailPrefix, via, childSession, dispatchId }: ReviewRowInput) {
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
