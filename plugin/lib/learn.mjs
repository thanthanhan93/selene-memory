import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { cfg } from '../../bin/infra/config.mjs';
import { BANK } from '../../bin/infra/roots.mjs';
import { DATE_RE } from '../../bin/infra/time.mjs';
import {
  applyDecisionsBatch,
  totalWaitingProposals,
  validateWriteTarget,
} from '../../bin/entity/learn-decisions.mjs';
import {
  hydrateProposal,
  learnIndexPath,
  learnProposalsDir,
  listProposalDays,
  listProposalsByFile,
  proposalDayPath,
  readDayProposals,
  readLearnIndex,
} from '../../bin/entity/learn-proposals.mjs';
import { invalid } from './clip.mjs';
import { fileGitHistory, gitHead, listUnapprovedFiles } from './learn-git.mjs';

const FORBIDDEN_DECIDE_FIELDS = ['text', 'before', 'path', 'target', 'content'];
const SNIPPET_BEFORE = 35;
const SNIPPET_AFTER = 90;

/** @param {string} path */
function stamp(path) {
  try {
    const s = statSync(path);
    return `${path}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${path}:-`;
  }
}

/** @param {string} bank */
function learnRev(bank) {
  const parts = [stamp(learnIndexPath(bank)), stamp(learnProposalsDir(bank)), gitHead(bank)];
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/** @param {unknown} v @returns {'accept'|'reject'|null} */
const normRec = v => (v === 'accept' || v === 'reject' ? v : null);

/** @param {unknown} input @returns {Record<string, any>} */
const asObj = input => (input && typeof input === 'object' && !Array.isArray(input) ? /** @type {Record<string, any>} */ (input) : {});

/** @param {string} day */
function assertValidDay(day) {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw invalid('Ngày không hợp lệ (cần YYYY-MM-DD)');
  }
}

/** @param {Record<string, any>} idx */
function firstProposalDayFromIndex(idx) {
  const keys = Object.keys(idx?.days ?? {}).sort();
  return keys.length > 0 ? keys[0] : '';
}

/** @param {Record<string, any>} p */
const isFailedLine = p => p.decision?.status === 'failed' || (p.decision?.status === 'waiting' && Boolean(p.decision?.reason));

/** @param {number} count @param {number} waiting @param {number} failed */
function dayState(count, waiting, failed) {
  if (count === 0) return 'empty';
  if (failed > 0) return 'failed';
  if (waiting === count) return 'waiting';
  if (waiting === 0) return 'done';
  return 'partly';
}

/** @param {Record<string, any>} raw @param {string} [bank] */
function mapProposal(raw, bank = BANK) {
  const p = hydrateProposal(raw, bank);
  return {
    day: p.day,
    number: p.number,
    op: p.op,
    title: p.title ?? null,
    situation: p.situation ?? null,
    rule: p.rule ?? null,
    reason: p.reason ?? null,
    recommendation: normRec(p.recommendation),
    ...(Array.isArray(p.answers) ? { answers: p.answers } : {}),
    ...(Array.isArray(p.evidenceIds) ? { evidenceIds: p.evidenceIds } : {}),
    ...(Array.isArray(p.sources) ? { sources: p.sources } : {}),
    ...(Array.isArray(p.notChecked) ? { notChecked: p.notChecked } : {}),
    ...(p.missingEvidence ? { missingEvidence: true } : {}),
    ...(Array.isArray(p.missingEvidenceRefs) && p.missingEvidenceRefs.length ? { missingEvidenceRefs: p.missingEvidenceRefs } : {}),
    ...(p.priorDecision && typeof p.priorDecision === 'object' ? { priorDecision: p.priorDecision } : {}),
    ...(typeof p.guidePointer === 'string' && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
    decision: p.decision ?? { status: 'waiting' },
    targets: Array.isArray(p.targets) ? p.targets : [],
  };
}

/** @param {string} text @param {string} q */
function makeSnippet(text, q) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  const at = clean.toLowerCase().indexOf(q);
  if (at < 0) return clean.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER);
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(clean.length, at + q.length + SNIPPET_AFTER);
  return clean.slice(start, end);
}

/** @param {{ bank?: string }} [opts] */
export function waitingLearnCount({ bank = BANK } = {}) {
  try {
    return totalWaitingProposals({ bank });
  } catch {
    return 0;
  }
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnDays(input, { bank = BANK } = {}) {
  const a = asObj(input);
  const pollMs = cfg('plugin.poll_ms');
  const rev = learnRev(bank);
  if (typeof a.rev === 'string' && a.rev && a.rev === rev) {
    return { unchanged: true, rev, pollMs };
  }
  const idx = readLearnIndex({ bank });
  const nextRev = learnRev(bank);
  const group = typeof a.group === 'string' ? a.group.trim() : '';
  const firstDay = firstProposalDayFromIndex(idx);
  const unapproved = listUnapprovedFiles({ bank, firstDay });

  /** @type {Map<string, { day: string, count: number, waiting: number, failed: number, state: string }>} */
  const dayMap = new Map();
  for (const [day, info] of Object.entries(idx.days)) {
    const count = Number(info?.count) || 0;
    const waiting = Number(info?.waiting) || 0;
    const failed = Number(info?.failed) || 0;
    dayMap.set(day, { day, count, waiting, failed, state: dayState(count, waiting, failed) });
  }
  const days = [...dayMap.values()].sort((x, y) => y.day.localeCompare(x.day));

  const totalWaiting = days.reduce((sum, d) => sum + d.waiting, 0);

  /** @type {Map<string, { target: string, count: number, unapproved: number }>} */
  const fileMap = new Map();
  for (const [target, refs] of Object.entries(idx.byFile)) {
    fileMap.set(target, { target, count: Array.isArray(refs) ? refs.length : 0, unapproved: 0 });
  }
  for (const f of unapproved.files) {
    const cur = fileMap.get(f.target);
    if (cur) cur.unapproved = f.unapprovedCount;
    else fileMap.set(f.target, { target: f.target, count: 0, unapproved: f.unapprovedCount });
  }

  let files = [...fileMap.values()].sort((x, y) => {
    if (x.target === 'me.md') return 1;
    if (y.target === 'me.md') return -1;
    return x.target.localeCompare(y.target);
  });

  if (group) {
    files = files.filter(f => f.target.startsWith(`groups/${group}/`));
  }

  return {
    unchanged: false,
    rev: nextRev,
    pollMs,
    totalWaiting,
    neverRun: Object.keys(idx.days).length === 0 && days.length === 0,
    days,
    files,
  };
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnDay(input, { bank = BANK } = {}) {
  const a = asObj(input);
  const day = a.day;
  assertValidDay(day);
  const idx = readLearnIndex({ bank });
  const firstDay = firstProposalDayFromIndex(idx);
  const unapproved = listUnapprovedFiles({ bank, firstDay }).byDay[day] ?? [];
  if (!existsSync(proposalDayPath(day, bank))) {
    return {
      day,
      state: dayState(0, 0, 0),
      count: 0,
      waiting: 0,
      failed: 0,
      recommendedCount: 0,
      lines: [],
      unapproved,
    };
  }
  const lines = readDayProposals(day, { bank }).map(p => mapProposal(p, bank));
  const count = lines.length;
  const waiting = lines.filter(p => p.decision?.status === 'waiting').length;
  const failed = lines.filter(isFailedLine).length;
  const recommendedCount = lines.filter(
    p => p.decision?.status === 'waiting' && (p.recommendation === 'accept' || p.recommendation === 'reject')
  ).length;
  return {
    day,
    state: dayState(count, waiting, failed),
    count,
    waiting,
    failed,
    recommendedCount,
    lines,
    unapproved,
  };
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnFile(input, { bank = BANK } = {}) {
  const a = asObj(input);
  const target = a.target;
  try {
    validateWriteTarget(target, bank);
  } catch (e) {
    throw invalid(/** @type {Error} */ (e).message);
  }
  const idx = readLearnIndex({ bank });
  const firstDay = firstProposalDayFromIndex(idx);
  const offset = Math.max(0, Number(a.offset) || 0);
  const limit = Math.min(100, Math.max(1, Number(a.limit) || 20));
  const allProposals = listProposalsByFile(target, { bank }).map(p => mapProposal(p, bank));
  const lines = allProposals.slice(offset, offset + limit);
  const history = fileGitHistory(target, { bank, proposals: allProposals, limit: 20, firstDay });
  return {
    target,
    total: allProposals.length,
    offset,
    limit,
    lines,
    history,
    hasMore: offset + limit < allProposals.length,
  };
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnSearch(input, { bank = BANK } = {}) {
  const a = asObj(input);
  const q = String(a.q ?? '').trim().toLowerCase();
  const group = String(a.group ?? '').trim();
  if (!q) return { total: 0, results: [] };

  const days = listProposalDays({ bank });
  const results = [];
  for (const { day } of days) {
    if (!existsSync(proposalDayPath(day, bank))) continue;
    const proposals = readDayProposals(day, { bank });
    for (const p of proposals) {
      const targets = Array.isArray(p.targets) ? p.targets : [];
      const matchingTargets = group
        ? targets.filter(t => t?.group === group || String(t?.target ?? '').startsWith(`groups/${group}/`))
        : targets;
      if (group && matchingTargets.length === 0) continue;

      const metaFields = [p.title, p.situation, p.rule, p.reason];
      const metaHit = metaFields.find(v => typeof v === 'string' && v.toLowerCase().includes(q));

      let targetHitEntry = null;
      let targetHitText = '';
      for (const t of matchingTargets) {
        const tFields = [t?.target, t?.before, t?.text, t?.ownerWords];
        const found = tFields.find(v => typeof v === 'string' && v.toLowerCase().includes(q));
        if (found) {
          targetHitEntry = t;
          targetHitText = found;
          break;
        }
      }

      if (!metaHit && !targetHitText) continue;
      const firstTarget = targetHitEntry ?? matchingTargets[0] ?? targets[0] ?? {};
      results.push({
        day: p.day ?? day,
        number: p.number,
        op: p.op,
        status: p.decision?.status ?? 'waiting',
        title: p.title ?? null,
        target: firstTarget.target ?? '',
        group: firstTarget.group ?? '',
        snippet: makeSnippet(metaHit ?? targetHitText, q),
      });
    }
  }
  const max = cfg('plugin.search_results_max');
  return { total: results.length, results: results.slice(0, max) };
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnDecide(input, { bank = BANK } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('learnDecide: input must be an object');
  }
  const a = /** @type {Record<string, any>} */ (input);
  for (const field of FORBIDDEN_DECIDE_FIELDS) {
    if (Object.hasOwn(a, field) && a[field] !== undefined) {
      throw invalid(`learnDecide: forbidden field ${field}`);
    }
  }
  const { day, number, status } = a;
  assertValidDay(day);
  if (!Number.isInteger(number) || number < 1) {
    throw invalid('learnDecide: number must be a positive integer');
  }
  if (status !== 'accepted' && status !== 'rejected') {
    throw invalid("learnDecide: status must be 'accepted' or 'rejected'");
  }
  try {
    const batch = applyDecisionsBatch(day, { numbers: [number], status }, { bank, onlyIfWaiting: true });
    const res = batch.results[0];
    if (!res?.ok) {
      return {
        ok: false,
        day,
        number,
        ...(res?.stale ? { stale: true } : {}),
        message: res?.message || `Đề xuất #${number} thất bại.`,
      };
    }
    return { ok: true, day, number, status };
  } catch (e) {
    return { ok: false, day, number, message: /** @type {Error} */ (e).message };
  }
}

/** @param {unknown} input @param {{ bank?: string }} [opts] */
export function learnApplyRecs(input, { bank = BANK } = {}) {
  const a = asObj(input);
  const { day } = a;
  assertValidDay(day);
  if (!existsSync(proposalDayPath(day, bank))) {
    return { ok: true, day, applied: [], skipped: 0, errors: [] };
  }
  const proposals = readDayProposals(day, { bank });
  const waiting = proposals.filter(p => p.decision?.status === 'waiting');
  /** @type {number[]} */
  const applied = [];
  /** @type {Array<{ number: number, message: string }>} */
  const errors = [];
  let skipped = 0;

  for (const p of waiting) {
    const rec = normRec(p.recommendation);
    if (!rec) {
      skipped += 1;
      continue;
    }
    const status = rec === 'accept' ? 'accepted' : 'rejected';
    try {
      const batch = applyDecisionsBatch(day, { numbers: [p.number], status }, { bank, onlyIfWaiting: true });
      const res = batch.results[0];
      if (res?.ok) applied.push(p.number);
      else errors.push({ number: p.number, message: res?.message || `Đề xuất #${p.number} thất bại.` });
    } catch (e) {
      errors.push({ number: p.number, message: /** @type {Error} */ (e).message });
    }
  }

  return { ok: errors.length === 0, day, applied, skipped, errors };
}
