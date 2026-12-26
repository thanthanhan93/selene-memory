// Learn decisions entity: the one owner of proposal write targets, guards and decision batches.
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { secretHits } from '../infra/secrets.mjs';
import { DATE_RE } from '../infra/time.mjs';
import { casesPath, readCases, withGroupWriteLock } from './group-memory.mjs';
import {
  PROPOSAL_STATUSES,
  proposalDayPath,
  readDayFile,
  readLearnIndex,
  updateIndexForDay,
  withProposalsLock,
  writeDayFile,
} from './learn-proposals.mjs';
import {
  appendLine,
  appendMeLine,
  findLineIndex,
  hasLine,
  removeMeLine,
  stripDash,
} from './rule-text.mjs';

const SAFE_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SAFE_MD_RE = /^[a-z0-9][a-z0-9._-]*\.md$/;
const GUIDE_RE = /^groups\/([^/]+)\/guide\.md$/;
const HOWTO_RE = /^groups\/([^/]+)\/howto\/([^/]+)$/;
const ME_LOCK_NAME = '__me__';

const normText = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const under = (p, dir) => p === dir || p.startsWith(dir + sep);

/** @param {string} target */
function parseWriteTarget(target) {
  if (typeof target !== 'string' || !target) {
    throw new Error('invalid write target: must be a non-empty string');
  }
  if (target.includes('\0') || target.includes('\\') || target.split('/').includes('..')) {
    throw new Error(`invalid write target: ${target}`);
  }
  if (target === 'me.md') {
    return { kind: /** @type {const} */ ('me'), group: null, parents: [] };
  }
  const guideMatch = GUIDE_RE.exec(target);
  if (guideMatch) {
    const group = guideMatch[1];
    if (!SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid write target: ${target}`);
    }
    return {
      kind: /** @type {const} */ ('guide'),
      group,
      parents: ['groups', `groups/${group}`],
    };
  }
  const howtoMatch = HOWTO_RE.exec(target);
  if (howtoMatch) {
    const [, group, file] = howtoMatch;
    if (!SAFE_NAME_RE.test(group) || group === 'learn' || !SAFE_MD_RE.test(file)) {
      throw new Error(`invalid write target: ${target}`);
    }
    return {
      kind: /** @type {const} */ ('howto'),
      group,
      parents: ['groups', `groups/${group}`, `groups/${group}/howto`],
    };
  }
  throw new Error(`invalid write target: ${target}`);
}

/** @param {string} target @param {string} bank */
export function validateWriteTarget(target, bank = BANK) {
  const parsed = parseWriteTarget(target);
  let bankRoot;
  try {
    bankRoot = realpathSync(bank);
  } catch (e) {
    throw new Error(`bank root unavailable: ${/** @type {Error} */ (e).message}`);
  }
  const groupsRootReal = join(bankRoot, 'groups');
  for (let i = 0; i < parsed.parents.length; i++) {
    const rel = parsed.parents[i];
    const dir = join(bankRoot, rel);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) continue;
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      throw new Error(`refusing unsafe directory target: ${target}`);
    }
    const allowedRoot = i === 0 ? bankRoot : groupsRootReal;
    if (st.isSymbolicLink() && !under(real, allowedRoot)) {
      throw new Error(`refusing symlink parent escaping bank root: ${rel}`);
    }
    if (!under(real, allowedRoot)) {
      throw new Error(`refusing parent path escaping bank root: ${rel}`);
    }
    if (!st.isDirectory() && !(st.isSymbolicLink() && lstatSync(real).isDirectory())) {
      throw new Error(`refusing non-directory parent path: ${rel}`);
    }
  }
  const fullPath = join(bankRoot, target);
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`refusing symlink target: ${target}`);
    }
    if (!st.isFile()) {
      throw new Error(`refusing non-regular file target: ${target}`);
    }
    let real;
    try {
      real = realpathSync(fullPath);
    } catch {
      throw new Error(`refusing unreadable target: ${target}`);
    }
    if (!real.startsWith(bankRoot + sep)) {
      throw new Error(`refusing target escaping bank root: ${target}`);
    }
  }
  return { target, fullPath, kind: parsed.kind, group: parsed.group };
}

/** @param {string} text @param {string} label */
function assertNoSecrets(text, label) {
  const hits = secretHits(String(text ?? ''));
  if (hits.length > 0) {
    const names = [...new Set(hits.map(h => h.name))];
    throw new Error(`refusing secret pattern in ${label}: ${names.join(', ')}`);
  }
}

/** @param {string} content */
function splitLines(content) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const lines = content === '' ? [] : content.split(/\r?\n/);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return { lines, eol, hasTrailingNewline };
}

/** @param {string[]} lines @param {string} eol @param {boolean} hasTrailingNewline */
function joinLines(lines, eol, hasTrailingNewline) {
  if (lines.length === 0) return '';
  return lines.join(eol) + (hasTrailingNewline ? eol : '');
}

/** @param {string[]} lines @param {string} needle */
function matchLineIndex(lines, needle) {
  const exact = String(needle ?? '').trim();
  if (!exact) return -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === exact) return i;
  }
  return findLineIndex(lines, exact);
}

/** @param {string} op @param {Record<string, any>} entry @param {string} content @param {{ target: string, kind: string }} info */
function applyOp(op, entry, content, info) {
  if (op === 'add') {
    const raw = String(entry.text ?? '').replace(/\r?\n+$/, '');
    if (!stripDash(raw)) throw new Error(`${info.target}: empty proposal text`);
    if (info.kind === 'me') return appendMeLine(content, raw);
    if (hasLine(content, raw)) return { content, changed: false, alreadyApplied: true };
    return { content: appendLine(content, raw), changed: true, alreadyApplied: false };
  }
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'edit') {
    const before = String(entry.before ?? '').replace(/\r?\n+$/, '');
    const after = String(entry.text ?? '').replace(/\r?\n+$/, '');
    const idx = matchLineIndex(lines, before);
    if (idx === -1) {
      if (matchLineIndex(lines, after) !== -1) return { content, changed: false, alreadyApplied: true };
      throw new Error(`${info.target}: target file changed since run (line not found)`);
    }
    lines[idx] = after;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true, alreadyApplied: false };
  }
  if (op === 'delete') {
    const lineText = String(entry.text || entry.before || '').replace(/\r?\n+$/, '');
    const idx = matchLineIndex(lines, lineText);
    if (idx === -1) return { content, changed: false, alreadyApplied: true };
    lines.splice(idx, 1);
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true, alreadyApplied: false };
  }
  throw new Error(`invalid proposal op: ${String(op)}`);
}

/** @param {string} op @param {Record<string, any>} entry @param {string} content @param {{ target: string, kind: string }} info */
function revertOp(op, entry, content, info) {
  if (op === 'add') {
    const lineText = String(entry.text ?? '').replace(/\r?\n+$/, '');
    if (info.kind === 'me') {
      const res = removeMeLine(content, lineText);
      if (!res.found) throw new Error(`${info.target}: target file changed there; cannot revert`);
      return { content: res.content, changed: res.changed };
    }
    const { lines, eol, hasTrailingNewline } = splitLines(content);
    const idx = matchLineIndex(lines, lineText);
    if (idx === -1) throw new Error(`${info.target}: target file changed there; cannot revert`);
    lines.splice(idx, 1);
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'edit') {
    const before = String(entry.before ?? '').replace(/\r?\n+$/, '');
    const after = String(entry.text ?? '').replace(/\r?\n+$/, '');
    const idx = matchLineIndex(lines, after);
    if (idx === -1) throw new Error(`${info.target}: target file changed there; cannot revert`);
    lines[idx] = before;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  if (op === 'delete') {
    const lineText = String(entry.text || entry.before || '').replace(/\r?\n+$/, '');
    if (info.kind === 'me') return appendMeLine(content, lineText);
    if (hasLine(content, lineText)) return { content, changed: false };
    return { content: appendLine(content, lineText), changed: true };
  }
  throw new Error(`invalid proposal op: ${String(op)}`);
}

/** @param {{ path: string, content: string }[]} writes */
function replaceFilesTogether(writes) {
  if (writes.length === 0) return;
  const files = writes.map(w => {
    const st = lstatSync(w.path, { throwIfNoEntry: false });
    return {
      ...w,
      tmp: `${w.path}.tmp-${process.pid}-${randomUUID()}`,
      original: st ? { bytes: readFileSync(w.path), mode: st.mode & 0o7777 } : null,
    };
  });
  const replaced = [];
  try {
    for (const f of files) {
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.tmp, f.content, f.original ? { mode: f.original.mode } : undefined);
      if (f.original) chmodSync(f.tmp, f.original.mode);
    }
    for (const f of files) {
      renameSync(f.tmp, f.path);
      replaced.push(f);
    }
  } catch (e) {
    const unrestored = [];
    for (const f of replaced) {
      try {
        if (f.original === null) {
          rmSync(f.path);
        } else {
          chmodSync(f.path, f.original.mode | 0o200);
          writeFileSync(f.path, f.original.bytes);
          chmodSync(f.path, f.original.mode);
        }
      } catch {
        unrestored.push(f.path);
      }
    }
    for (const f of files) {
      try { rmSync(f.tmp, { force: true }); } catch {}
    }
    if (unrestored.length) {
      throw new Error(`${/** @type {Error} */ (e).message}; could not restore ${unrestored.join(', ')}`, { cause: e });
    }
    throw e;
  }
}

/** @param {Array<Record<string, any>>} cases */
function buildCasesContent(cases) {
  return cases.map(c => JSON.stringify(c) + '\n').join('');
}

/**
 * Compute cases.jsonl writes (without executing yet) for adding/removing dropped cases.
 * Returns empty array for `op === 'delete'` (rejecting a delete keeps the rule, never drops it).
 * @param {Record<string, any>} proposal
 * @param {'add'|'remove'} action
 * @param {string} at
 * @param {string} bank
 */
function planCasesWrites(proposal, action, at, bank) {
  if (proposal.op === 'delete') return [];
  /** @type {Map<string, Array<Record<string, any>>>} */
  const casesByGroup = new Map();
  /** @type {Set<string>} */
  const dirtyGroups = new Set();

  for (const entry of proposal.targets ?? []) {
    const group = entry?.group;
    if (typeof group !== 'string' || !SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid target group: ${String(group)}`);
    }
    if (!casesByGroup.has(group)) {
      casesByGroup.set(group, [...readCases(group, bank)]);
    }
    const cases = casesByGroup.get(group);
    const text = String(entry.text || entry.before || '').trim();
    const lesson = stripDash(text);
    const keyText = normText(text);
    const keyLesson = normText(lesson);
    const matches = (/** @type {Record<string, any>} */ c) => Boolean(
      c && c.status === 'dropped' && (
        (keyText !== '' && normText(c.text) === keyText) ||
        (keyLesson !== '' && normText(c.lesson) === keyLesson)
      )
    );
    if (action === 'add') {
      if (!cases.some(matches)) {
        cases.push({ at, text, lesson, count: 1, status: 'dropped', droppedAt: at });
        dirtyGroups.add(group);
      }
    } else {
      const kept = cases.filter(c => !matches(c));
      if (kept.length !== cases.length) {
        casesByGroup.set(group, kept);
        dirtyGroups.add(group);
      }
    }
  }

  return [...dirtyGroups].map(group => ({
    path: casesPath(group, bank),
    content: buildCasesContent(casesByGroup.get(group) ?? []),
  }));
}

/** @param {Record<string, any>} proposal @param {'apply'|'revert'} mode @param {string} bank */
function planTargetWrites(proposal, mode, bank) {
  const targets = proposal.targets ?? [];
  const validated = targets.map(entry => {
    const info = validateWriteTarget(entry?.target, bank);
    assertNoSecrets(entry?.text ?? '', `${entry.target} (text)`);
    assertNoSecrets(entry?.before ?? '', `${entry.target} (before)`);
    return { entry, info };
  });
  /** @type {Map<string, string>} */
  const initialContents = new Map();
  /** @type {Map<string, string>} */
  const workingContents = new Map();
  /** @type {Set<string>} */
  const dirtyPaths = new Set();

  for (const { info } of validated) {
    if (!workingContents.has(info.fullPath)) {
      const raw = existsSync(info.fullPath) ? readFileSync(info.fullPath, 'utf8') : '';
      initialContents.set(info.fullPath, raw);
      workingContents.set(info.fullPath, raw);
    }
  }

  for (const { entry, info } of validated) {
    const cur = workingContents.get(info.fullPath) ?? '';
    const res = mode === 'apply'
      ? applyOp(proposal.op, entry, cur, info)
      : revertOp(proposal.op, entry, cur, info);
    if (res.changed) {
      workingContents.set(info.fullPath, res.content);
      dirtyPaths.add(info.fullPath);
    }
  }

  const writes = [];
  for (const fullPath of dirtyPaths) {
    const next = workingContents.get(fullPath) ?? '';
    if (next !== initialContents.get(fullPath)) {
      writes.push({ path: fullPath, content: next });
    }
  }
  return writes;
}

/** @param {Record<string, any>} proposal */
function lockNamesForProposal(proposal) {
  const names = new Set();
  for (const entry of proposal?.targets ?? []) {
    if (typeof entry?.group === 'string' && SAFE_NAME_RE.test(entry.group) && entry.group !== 'learn') {
      names.add(entry.group);
    }
    if (entry?.target === 'me.md') {
      names.add(ME_LOCK_NAME);
    }
  }
  return [...names].sort();
}

/**
 * Acquires group write locks in sorted order to avoid deadlocks.
 * @template T
 * @param {string[]} names
 * @param {string} bank
 * @param {() => T} fn
 * @returns {T}
 */
function withSortedGroupLocks(names, bank, fn) {
  let run = fn;
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i];
    const next = run;
    run = () => withGroupWriteLock(name, bank, next);
  }
  return run();
}

/**
 * Applies a decision to a single proposal while the caller already holds proposals + group locks.
 * Returns `{ ok, status, message?, stale? }`.
 * @param {Record<string, any>} proposal
 * @param {string} status
 * @param {{ reason?: string, at: string, bank: string, onlyIfWaiting: boolean }} opts
 */
function applySingleLocked(proposal, status, { reason, at, bank, onlyIfWaiting }) {
  const prevStatus = proposal.decision?.status ?? 'waiting';
  if (onlyIfWaiting && prevStatus !== 'waiting') {
    return {
      number: proposal.number,
      ok: false,
      status: prevStatus,
      stale: true,
      message: `Đề xuất #${proposal.number} đã được xử lý (${prevStatus}).`,
    };
  }

  const nextDecision = { status, at, ...(reason ? { reason } : {}) };

  try {
    if (status === 'accepted') {
      if (prevStatus === 'accepted') {
        proposal.decision = nextDecision;
        return { number: proposal.number, ok: true, status };
      }
      const writes = planTargetWrites(proposal, 'apply', bank);
      const caseWrites = prevStatus === 'rejected'
        ? planCasesWrites(proposal, 'remove', at, bank)
        : [];
      replaceFilesTogether([...writes, ...caseWrites]);
      proposal.decision = nextDecision;
      return { number: proposal.number, ok: true, status };
    }

    if (status === 'rejected') {
      if (prevStatus === 'rejected') {
        proposal.decision = nextDecision;
        return { number: proposal.number, ok: true, status };
      }
      const writes = prevStatus === 'accepted'
        ? planTargetWrites(proposal, 'revert', bank)
        : [];
      const caseWrites = planCasesWrites(proposal, 'add', at, bank);
      replaceFilesTogether([...writes, ...caseWrites]);
      proposal.decision = nextDecision;
      return { number: proposal.number, ok: true, status };
    }

    if (status === 'waiting') {
      const writes = prevStatus === 'accepted'
        ? planTargetWrites(proposal, 'revert', bank)
        : [];
      const caseWrites = prevStatus === 'rejected'
        ? planCasesWrites(proposal, 'remove', at, bank)
        : [];
      replaceFilesTogether([...writes, ...caseWrites]);
      proposal.decision = nextDecision;
      return { number: proposal.number, ok: true, status };
    }

    proposal.decision = nextDecision;
    return { number: proposal.number, ok: true, status };
  } catch (e) {
    const message = /** @type {Error} */ (e).message;
    // Only return a `waiting` proposal to `waiting` with failure reason on failed accept.
    // When changing an existing `accepted` or `rejected` decision fails, preserve the old decision intact.
    if (status === 'accepted' && prevStatus === 'waiting') {
      proposal.decision = { status: 'waiting', at, reason: message };
    }
    return { number: proposal.number, ok: false, status: proposal.decision?.status ?? prevStatus, message };
  }
}

/**
 * Processes every requested proposal number under fixed-order locks (sorted group write locks, then proposals lock).
 * Re-reads the day file inside the locks and never aborts remaining numbers when one fails.
 * @param {string} day
 * @param {{ numbers: number[], status: string, reason?: string, at?: string }} opts
 * @param {{ bank?: string, onlyIfWaiting?: boolean }} [ctx]
 */
export function applyDecisionsBatch(
  day,
  { numbers, status, reason, at = new Date().toISOString() },
  { bank = BANK, onlyIfWaiting = false } = {}
) {
  if (typeof day !== 'string' || !DATE_RE.test(day)) {
    throw new Error(`invalid day ${String(day)} (expected YYYY-MM-DD)`);
  }
  if (!PROPOSAL_STATUSES.includes(status)) {
    throw new Error(`invalid status ${String(status)} (expected ${PROPOSAL_STATUSES.join('|')})`);
  }
  if (!Array.isArray(numbers) || numbers.length === 0 || !numbers.every(n => Number.isInteger(n) && n >= 1)) {
    throw new Error('numbers must be a non-empty list of positive integers');
  }
  if (reason !== undefined && typeof reason !== 'string') {
    throw new Error('reason must be a string');
  }
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
    throw new Error(`invalid timestamp ${String(at)}`);
  }

  const file = proposalDayPath(day, bank);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
    const initialProposals = readDayFile(file, day);
    const initialByNumber = new Map(initialProposals.map(p => [p.number, p]));

    const lockNamesSet = new Set();
    for (const n of numbers) {
      const p = initialByNumber.get(n);
      if (p) for (const name of lockNamesForProposal(p)) lockNamesSet.add(name);
    }
    const lockNames = [...lockNamesSet].sort();

    const outcome = withSortedGroupLocks(lockNames, bank, () =>
      withProposalsLock(bank, () => {
        if (!existsSync(file)) throw new Error(`no proposals for day ${day}`);
        const proposals = readDayFile(file, day);
        const byNumber = new Map(proposals.map(p => [p.number, p]));

        for (const n of numbers) {
          const p = byNumber.get(n);
          if (!p) continue;
          for (const name of lockNamesForProposal(p)) {
            if (!lockNamesSet.has(name)) return null;
          }
        }

        /** @type {Array<{ number: number, ok: boolean, status: string, message?: string, stale?: boolean }>} */
        const results = [];
        let dirty = false;

        for (const n of numbers) {
          const proposal = byNumber.get(n);
          if (!proposal) {
            results.push({ number: n, ok: false, status: 'missing', message: `unknown proposal number ${n} for day ${day}` });
            continue;
          }
          const beforeDecision = JSON.stringify(proposal.decision ?? null);
          const res = applySingleLocked(proposal, status, { reason, at, bank, onlyIfWaiting });
          if (JSON.stringify(proposal.decision ?? null) !== beforeDecision) dirty = true;
          results.push(res);
        }

        if (dirty) {
          writeDayFile(file, proposals);
          updateIndexForDay(day, proposals, bank);
        }

        return { ok: results.every(r => r.ok), results, proposals };
      })
    );

    if (outcome !== null) return outcome;
  }

  throw new Error(`proposals for day ${day} changed targets repeatedly while acquiring locks; retry`);
}

/** @param {{ bank?: string }} [opts] */
export function totalWaitingProposals({ bank = BANK } = {}) {
  const idx = readLearnIndex({ bank });
  let total = 0;
  for (const info of Object.values(idx.days)) {
    total += Number(info?.waiting) || 0;
  }
  return total;
}
