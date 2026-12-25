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
  decideProposals,
  readDayProposals,
  readLearnIndex,
} from './learn-proposals.mjs';

const SAFE_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SAFE_MD_RE = /^[a-z0-9][a-z0-9._-]*\.md$/;
const GUIDE_RE = /^groups\/([^/]+)\/guide\.md$/;
const HOWTO_RE = /^groups\/([^/]+)\/howto\/([^/]+)$/;

const stripDash = s => String(s ?? '').trim().replace(/^-\s+/, '').trim();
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
function hasExactLine(lines, needle) {
  const exact = String(needle ?? '').trim();
  return exact !== '' && lines.some(l => l.trim() === exact);
}

/** @param {string[]} lines @param {string} needle */
function findLineIndex(lines, needle) {
  const exact = String(needle ?? '').trim();
  if (!exact) return -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === exact) return i;
  }
  const stripped = stripDash(exact);
  if (!stripped) return -1;
  const dashMatches = [];
  for (let i = 0; i < lines.length; i++) {
    if (stripDash(lines[i]) === stripped) dashMatches.push(i);
  }
  return dashMatches.length === 1 ? dashMatches[0] : -1;
}

/** @param {string} op @param {Record<string, any>} entry @param {string} content @param {string} target */
function applyOp(op, entry, content, target) {
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'add') {
    const lineText = String(entry.text ?? '').replace(/\r?\n+$/, '');
    if (!lineText.trim()) throw new Error(`${target}: empty proposal text`);
    if (hasExactLine(lines, lineText)) return { content, changed: false, alreadyApplied: true };
    lines.push(lineText);
    return { content: joinLines(lines, eol, true), changed: true, alreadyApplied: false };
  }
  if (op === 'edit') {
    const before = String(entry.before ?? '').replace(/\r?\n+$/, '');
    const after = String(entry.text ?? '').replace(/\r?\n+$/, '');
    const idx = findLineIndex(lines, before);
    if (idx === -1) {
      if (hasExactLine(lines, after)) return { content, changed: false, alreadyApplied: true };
      throw new Error(`${target}: target file changed since run (line not found)`);
    }
    lines[idx] = after;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true, alreadyApplied: false };
  }
  if (op === 'delete') {
    const lineText = String(entry.text || entry.before || '').replace(/\r?\n+$/, '');
    const idx = findLineIndex(lines, lineText);
    if (idx === -1) return { content, changed: false, alreadyApplied: true };
    lines.splice(idx, 1);
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true, alreadyApplied: false };
  }
  throw new Error(`invalid proposal op: ${String(op)}`);
}

/** @param {string} op @param {Record<string, any>} entry @param {string} content @param {string} target */
function revertOp(op, entry, content, target) {
  const { lines, eol, hasTrailingNewline } = splitLines(content);
  if (op === 'add') {
    const lineText = String(entry.text ?? '').replace(/\r?\n+$/, '');
    const idx = findLineIndex(lines, lineText);
    if (idx === -1) throw new Error(`${target}: target file changed there; cannot revert`);
    lines.splice(idx, 1);
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  if (op === 'edit') {
    const before = String(entry.before ?? '').replace(/\r?\n+$/, '');
    const after = String(entry.text ?? '').replace(/\r?\n+$/, '');
    const idx = findLineIndex(lines, after);
    if (idx === -1) throw new Error(`${target}: target file changed there; cannot revert`);
    lines[idx] = before;
    return { content: joinLines(lines, eol, hasTrailingNewline), changed: true };
  }
  if (op === 'delete') {
    const lineText = String(entry.text || entry.before || '').replace(/\r?\n+$/, '');
    if (hasExactLine(lines, lineText)) return { content, changed: false };
    lines.push(lineText);
    return { content: joinLines(lines, eol, true), changed: true };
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

/** @param {string} file @param {Array<Record<string, any>>} cases */
function writeCasesAtomic(file, cases) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmp, cases.map(c => JSON.stringify(c) + '\n').join(''));
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

/** @param {Record<string, any>} proposal @param {string} at @param {string} bank */
function recordRejectedCases(proposal, at, bank) {
  for (const entry of proposal.targets ?? []) {
    const group = entry?.group;
    if (typeof group !== 'string' || !SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid target group: ${String(group)}`);
    }
    const text = String(entry.text || entry.before || '').trim();
    const lesson = stripDash(text);
    const keyText = normText(text);
    const keyLesson = normText(lesson);
    withGroupWriteLock(group, bank, () => {
      const cases = readCases(group, bank);
      const exists = cases.some(c =>
        c && c.status === 'dropped' && (
          (keyText !== '' && normText(c.text) === keyText) ||
          (keyLesson !== '' && normText(c.lesson) === keyLesson)
        )
      );
      if (exists) return;
      cases.push({ at, text, lesson, count: 1, status: 'dropped', droppedAt: at });
      writeCasesAtomic(casesPath(group, bank), cases);
    });
  }
}

/** @param {Record<string, any>} proposal @param {string} bank */
function removeRejectedCases(proposal, bank) {
  for (const entry of proposal.targets ?? []) {
    const group = entry?.group;
    if (typeof group !== 'string' || !SAFE_NAME_RE.test(group) || group === 'learn') {
      throw new Error(`invalid target group: ${String(group)}`);
    }
    const text = String(entry.text || entry.before || '').trim();
    const lesson = stripDash(text);
    const keyText = normText(text);
    const keyLesson = normText(lesson);
    withGroupWriteLock(group, bank, () => {
      const cases = readCases(group, bank);
      const kept = cases.filter(c => !(
        c && c.status === 'dropped' && (
          (keyText !== '' && normText(c.text) === keyText) ||
          (keyLesson !== '' && normText(c.lesson) === keyLesson)
        )
      ));
      if (kept.length !== cases.length) {
        writeCasesAtomic(casesPath(group, bank), kept);
      }
    });
  }
}

/** @param {Record<string, any>} proposal @param {'apply'|'revert'} mode @param {string} bank */
function applyProposalTargets(proposal, mode, bank) {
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
      ? applyOp(proposal.op, entry, cur, info.target)
      : revertOp(proposal.op, entry, cur, info.target);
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
  replaceFilesTogether(writes);
}

/** @param {string} day @param {{ numbers: number[], status: string, reason?: string, at?: string }} opts @param {{ bank?: string }} [ctx] */
export function applyDecision(day, { numbers, status, reason, at = new Date().toISOString() }, { bank = BANK } = {}) {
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

  const proposals = readDayProposals(day, { bank });
  const byNumber = new Map(proposals.map(p => [p.number, p]));
  for (const n of numbers) {
    if (!byNumber.has(n)) throw new Error(`unknown proposal number ${n} for day ${day}`);
  }

  let latest = proposals;
  for (const n of numbers) {
    const proposal = byNumber.get(n);
    if (status === 'accepted') {
      try {
        applyProposalTargets(proposal, 'apply', bank);
        latest = decideProposals(day, { numbers: [n], status: 'accepted', reason, at }, { bank });
      } catch (e) {
        const message = /** @type {Error} */ (e).message;
        decideProposals(day, { numbers: [n], status: 'waiting', reason: message, at }, { bank });
        throw e;
      }
    } else if (status === 'rejected') {
      recordRejectedCases(proposal, at, bank);
      latest = decideProposals(day, { numbers: [n], status: 'rejected', reason, at }, { bank });
    } else if (status === 'waiting') {
      const prevStatus = proposal.decision?.status;
      if (prevStatus === 'accepted') {
        applyProposalTargets(proposal, 'revert', bank);
      } else if (prevStatus === 'rejected') {
        removeRejectedCases(proposal, bank);
      }
      latest = decideProposals(day, { numbers: [n], status: 'waiting', reason, at }, { bank });
    } else {
      latest = decideProposals(day, { numbers: [n], status: 'failed', reason, at }, { bank });
    }
  }
  return latest;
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
