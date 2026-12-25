import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { guidePath, howtoDir, isDroppedLine } from '../../entity/group-memory.mjs';
import { clipText } from './learn-model.mjs';

const HOWTO_RE = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/;

const stripDash = s => String(s ?? '').trim().replace(/^-\s+/, '').trim();
const sameLine = (a, b) => { const x = stripDash(a), y = stripDash(b); return x !== '' && x === y; };
const hasLine = (text, line) => String(text).split('\n').some(l => sameLine(l, line));
const appendLine = (text, line) => {
  const body = String(text).replace(/\n+$/, '');
  const entry = `- ${stripDash(line)}`;
  return body ? `${body}\n${entry}\n` : `${entry}\n`;
};
const replaceLine = (oldLine, newLine) => {
  const lead = (oldLine.match(/^\s*/) || [''])[0];
  const dash = /^\s*-\s+/.test(oldLine) ? '- ' : '';
  return `${lead}${dash}${newLine}`;
};
const findLineIndex = (lines, target) => {
  const want = stripDash(target);
  if (!want) return -1;
  return lines.findIndex(l => stripDash(l) === want);
};

export function loadFiles(name, bank) {
  const files = new Map();
  const gp = guidePath(name, bank);
  const gText = existsSync(gp) ? readFileSync(gp, 'utf8') : '';
  files.set('guide', { target: 'guide', path: gp, label: 'guide.md', before: gText, text: gText });
  const hd = howtoDir(name, bank);
  if (!existsSync(hd)) return files;
  const names = readdirSync(hd).filter(f => f.endsWith('.md')).sort();
  for (const f of names) {
    const p = join(hd, f);
    const txt = readFileSync(p, 'utf8');
    files.set(`howto:${f}`, { target: `howto:${f}`, path: p, label: `howto/${f}`, before: txt, text: txt });
  }
  return files;
}

export function loadTarget(files, name, bank, target) {
  if (files.has(target)) return files.get(target);
  let path, label;
  if (target === 'guide') { path = guidePath(name, bank); label = 'guide.md'; }
  else if (target.startsWith('howto:')) {
    const file = target.slice('howto:'.length);
    if (!HOWTO_RE.test(file)) { console.error(`bank: group learn: invalid howto file ${clipText(file, 80)}`); return null; }
    path = join(howtoDir(name, bank), file);
    label = `howto/${file}`;
  } else { console.error(`bank: group learn: unknown target ${clipText(target, 80)}`); return null; }
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const entry = { target, path, label, before, text: before };
  files.set(target, entry);
  return entry;
}

function countDirectiveIds(directives) {
  const idCounts = new Map();
  for (const d of directives) idCounts.set(d.id, (idCounts.get(d.id) || 0) + 1);
  return idCounts;
}

function rejectDuplicateOrMalformed(d, { idCounts, rejectedIds, unsure }) {
  if (idCounts.get(d.id) > 1) {
    if (!rejectedIds.has(d.id)) {
      rejectedIds.add(d.id);
      console.error(`bank: group learn: duplicate directives for ${d.id}; none applied`);
      unsure.push({ text: `not applied: duplicate directives for ${d.id}`, words: d.words, reply: d.reply });
    }
    return true;
  }
  if (d.malformed) {
    if (!rejectedIds.has(d.id)) {
      rejectedIds.add(d.id);
      console.error(`bank: group learn: ${d.malformed}; none applied`);
      unsure.push({ text: `not applied: ${d.malformed}`, words: d.words, reply: d.reply });
    }
    return true;
  }
  return false;
}

function applyNonFileDirective(d, { otherGroups, processedIds, handoffs, unsure, unsureBy, meProposals, facts, saveCase, fail, at }) {
  if (d.kind === 'DROP') { processedIds.add(d.id); return true; }
  if (d.kind === 'OTHER_GROUP') {
    if (/^i\d+$/.test(d.id)) { fail(d, `OTHER_GROUP is only allowed for transcript lines, not inbox item ${d.id}`); return true; }
    if (!otherGroups.includes(d.target)) { fail(d, `unknown other group for ${d.id}: ${clipText(d.target, 80)}`); return true; }
    processedIds.add(d.id);
    handoffs.push({ id: d.id, toGroup: d.target, reason: d.text, words: d.words, reply: d.reply });
    return true;
  }
  if (d.kind === 'UNSURE') { unsure.push({ text: d.text, words: d.words, reply: d.reply }); unsureBy.set(d.id, d.text); processedIds.add(d.id); return true; }
  if (d.kind === 'REPEAT') { saveCase({ text: d.words, lesson: d.text, at }); processedIds.add(d.id); return true; }
  if (d.kind === 'ME') {
    const line = String(d.text ?? '').trim();
    if (!line) { fail(d, `empty ME directive for ${d.id}`); return true; }
    meProposals.push({ line, words: d.words, reply: d.reply });
    saveCase({ text: d.words, lesson: line, at });
    processedIds.add(d.id);
    return true;
  }
  if (d.kind === 'FACT') {
    const line = String(d.text ?? '').trim();
    if (!line) { fail(d, `empty FACT directive for ${d.id}`); return true; }
    facts.push({ text: line, words: d.words, reply: d.reply });
    processedIds.add(d.id);
    return true;
  }
  return false;
}

function applyAddDirective(d, entry, { cases, unsure, changes, processedIds, saveCase, fail, at }) {
  const line = String(d.text ?? '').trim();
  if (!line) { fail(d, `empty ADD directive for ${d.id}`); return; }
  if (isDroppedLine(cases, line)) {
    console.error(`bank: group learn: skipped dropped line for ${d.id}`);
    unsure.push({ text: 'skipped dropped line', words: d.words, reply: d.reply });
    processedIds.add(d.id);
    return;
  }
  if (hasLine(entry.text, line)) { saveCase({ text: d.words, lesson: stripDash(line), at }); processedIds.add(d.id); return; }
  entry.text = appendLine(entry.text, line);
  changes.push({ id: d.id, file: entry.label, before: '(none)', after: `- ${stripDash(line)}`, words: d.words, reply: d.reply });
  saveCase({ text: d.words, lesson: stripDash(line), at });
  processedIds.add(d.id);
}

function applyEditDirective(d, entry, { cases, unsure, changes, processedIds, saveCase, fail, at }) {
  const oldRaw = String(d.oldText ?? '').trim();
  const newLine = stripDash(String(d.text ?? '')).trim();
  if (!oldRaw || !newLine) { fail(d, `empty EDIT directive for ${d.id}`); return; }
  if (isDroppedLine(cases, newLine) || isDroppedLine(cases, oldRaw)) {
    console.error(`bank: group learn: skipped dropped line for ${d.id}`);
    unsure.push({ text: 'skipped dropped line', words: d.words, reply: d.reply });
    processedIds.add(d.id);
    return;
  }
  const lines = entry.text.split('\n');
  const idx = findLineIndex(lines, oldRaw);
  if (idx < 0) { fail(d, `line not found for edit in ${entry.label}: ${clipText(oldRaw, 120)}`); return; }
  const oldLine = lines[idx];
  const replaced = replaceLine(oldLine, newLine);
  lines[idx] = replaced;
  entry.text = lines.join('\n');
  changes.push({ id: d.id, file: entry.label, before: oldLine, after: replaced, words: d.words, reply: d.reply });
  saveCase({ text: d.words, lesson: newLine, at });
  processedIds.add(d.id);
}

function applyDeleteDirective(d, entry, { changes, processedIds, saveCase, fail, at }) {
  const rawText = String(d.text ?? '').trim();
  if (!rawText) { fail(d, `empty DELETE directive for ${d.id}`); return; }
  const lines = entry.text.split('\n');
  const idx = findLineIndex(lines, rawText);
  if (idx < 0) { fail(d, `line not found for delete in ${entry.label}: ${clipText(rawText, 120)}`); return; }
  const removed = lines[idx];
  lines.splice(idx, 1);
  entry.text = lines.join('\n');
  changes.push({ id: d.id, file: entry.label, before: removed, after: '(removed)', words: d.words, reply: d.reply });
  saveCase({ text: d.words, lesson: stripDash(rawText), at });
  processedIds.add(d.id);
}

export function applyDirectives({ directives, files, cases, name, bank, at, otherGroups = [] }) {
  const changes = [];
  const meProposals = [];
  const facts = [];
  const unsure = [];
  const unsureBy = new Map();
  const plannedCases = [];
  const processedIds = new Set();
  const handoffs = [];
  const idCounts = countDirectiveIds(directives);
  const rejectedIds = new Set();
  const saveCase = spec => { plannedCases.push(spec); };
  const fail = (d, reason) => {
    console.error(`bank: group learn: ${reason}`);
    unsure.push({ text: `not applied: ${reason}`, words: d.words, reply: d.reply });
  };
  const ctx = { cases, otherGroups, idCounts, rejectedIds, changes, meProposals, facts, unsure, unsureBy, processedIds, handoffs, saveCase, fail, at };
  for (const d of directives) {
    if (rejectDuplicateOrMalformed(d, ctx)) continue;
    if (applyNonFileDirective(d, ctx)) continue;
    const entry = loadTarget(files, name, bank, d.target);
    if (!entry) { fail(d, `unknown or invalid target for ${d.id}: ${clipText(d.target, 80)}`); continue; }
    if (d.kind === 'ADD') applyAddDirective(d, entry, ctx);
    else if (d.kind === 'EDIT') applyEditDirective(d, entry, ctx);
    else if (d.kind === 'DELETE') applyDeleteDirective(d, entry, ctx);
  }
  return { changes, meProposals, facts, unsure, unsureBy, plannedCases, processedIds, handoffs };
}
