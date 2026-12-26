// Group learn apply: resolves proposal points against guide and howto files and applies them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { guidePath, howtoDir, findDroppedCase, mePath } from '../../entity/group-memory.mjs';
import { INCIDENT_CAUSES, compareEventToRejection } from '../../entity/learn-incidents.mjs';
import { appendLine, findLineIndex, hasLine, replaceLine, stripDash } from '../../entity/rule-text.mjs';
import { clipText } from './learn-model.mjs';

const HOWTO_RE = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/;
const DEC_ID_RE = /^dec:(\d{4}-\d{2}-\d{2})#(\d+)$/;
const RULE_ID_RE = /^(.+)#L(\d+)$/;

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

function loadTargetInfo(files, name, bank, target) {
  if (target === 'me') {
    const mp = mePath(bank);
    const before = existsSync(mp) ? readFileSync(mp, 'utf8') : '';
    return { target: 'me', isNew: false, targetPath: 'me.md', label: 'me.md', before };
  }
  if (files.has(target)) {
    const entry = files.get(target);
    return { target, isNew: false, targetPath: `groups/${name}/${entry.label}`, label: entry.label, before: entry.before };
  }
  if (target.startsWith('howto:')) {
    const file = target.slice('howto:'.length);
    if (!HOWTO_RE.test(file)) return null;
    const path = join(howtoDir(name, bank), file);
    const exists = existsSync(path);
    const before = exists ? readFileSync(path, 'utf8') : '';
    return { target, isNew: !exists, targetPath: `groups/${name}/howto/${file}`, label: `howto/${file}`, before };
  }
  return null;
}

function resolveSourcesForPoint(eventIds, byN, byI) {
  const sources = [];
  const seen = new Set();
  for (const id of eventIds ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (/^i\d+$/.test(id)) {
      const it = byI.get(id);
      if (!it) continue;
      sources.push({
        eventId: id,
        sourceId: it.sourceId ?? (it.sourceEventId ? `inbox:${it.session ?? 'unknown'}:${it.sourceEventId}` : null),
        evidenceRef: it.evidenceRef ?? null,
        ownerWords: String(it.text ?? ''),
        agentReply: '',
        at: it.at ?? null,
        repo: null,
        session: it.session ?? null,
      });
      continue;
    }
    const m = byN.get(Number(id));
    if (!m) continue;
    sources.push({
      eventId: id,
      sourceId: m.sourceId ?? null,
      evidenceRef: m.evidenceRef ?? null,
      ownerWords: String(m.msg ?? ''),
      agentReply: String(m.before ?? ''),
      at: m.at ?? m.d ?? null,
      repo: m.cwd ?? null,
      session: m.session ?? m.sid ?? null,
    });
  }
  return sources;
}

function findPriorDecision(evidenceIds, priorDecisionsById) {
  for (const evId of evidenceIds ?? []) {
    if (!DEC_ID_RE.test(evId)) continue;
    const found = priorDecisionsById.get(evId);
    if (found) {
      return {
        day: found.day,
        number: found.number,
        status: found.decision?.status ?? 'waiting',
        at: found.decision?.at ?? null,
        ...(typeof found.decision?.reason === 'string' && found.decision.reason ? { reason: found.decision.reason } : {}),
      };
    }
  }
  return null;
}

function enforceRecommendation(answers, notChecked, modelRec) {
  const allYes = Array.isArray(answers) && answers.length === 4 && answers.every(a => a === 'yes');
  if (allYes && (!Array.isArray(notChecked) || notChecked.length === 0) && modelRec === 'accept') {
    return 'accept';
  }
  return 'reject';
}

function buildProposalTargets({ name, op, info, beforeLine, afterLine, guidePointer }) {
  const primary = {
    group: name,
    target: info.targetPath,
    before: beforeLine,
    text: afterLine,
    ownerWords: '',
    agentReply: '',
  };
  if (info.isNew && op === 'add' && typeof guidePointer === 'string' && guidePointer.trim()) {
    return [
      primary,
      {
        group: name,
        target: `groups/${name}/guide.md`,
        before: '',
        text: guidePointer.trim(),
        ownerWords: '',
        agentReply: '',
      },
    ];
  }
  return [primary];
}

export function applyPoints({
  points,
  events,
  messages,
  inboxItems,
  files,
  cases,
  name,
  bank,
  otherGroups = [],
  priorDecisions = [],
  clipReply = s => s,
}) {
  const byN = new Map(messages.map(m => [m.n, m]));
  const byI = new Map(inboxItems.map(it => [it.id, it]));
  const priorDecisionsById = new Map();
  for (const d of priorDecisions) {
    if (d && typeof d.day === 'string' && Number.isInteger(d.number)) {
      priorDecisionsById.set(`dec:${d.day}#${d.number}`, d);
    }
  }

  const changes = [];
  const meProposals = [];
  const proposalItems = [];
  const facts = [];
  const unsure = [];
  const unsureBy = new Map();
  const plannedIncidents = [];
  const processedIds = new Set();
  const failedEventIds = new Set();
  const handoffs = [];
  const pendingProposals = [];

  const failPoint = (p, reason, sources) => {
    console.error(`bank: group learn: ${reason}`);
    const first = sources[0] ?? { ownerWords: '', agentReply: '' };
    unsure.push({ text: `not applied: ${reason}`, words: first.ownerWords, reply: first.agentReply });
    for (const eid of p.eventIds ?? []) failedEventIds.add(eid);
  };

  for (const p of points ?? []) {
    const sources = resolveSourcesForPoint(p.eventIds, byN, byI);
    const primarySource = sources[0] ?? { ownerWords: '', agentReply: '' };

    if (p.kind === 'drop') {
      continue;
    }
    if (p.kind === 'other_group') {
      if (!otherGroups.includes(p.group)) {
        failPoint(p, `unknown other group for ${p.id}: ${clipText(p.group, 80)}`, sources);
        continue;
      }
      for (const s of sources) {
        if (/^i\d+$/.test(s.eventId)) {
          failPoint(p, `other_group is only allowed for transcript events, not inbox item ${s.eventId}`, sources);
          continue;
        }
        handoffs.push({ id: s.eventId, toGroup: p.group, reason: p.reason, words: s.ownerWords, reply: s.agentReply });
      }
      continue;
    }
    if (p.kind === 'fact') {
      facts.push({ text: p.reason, words: primarySource.ownerWords, reply: primarySource.agentReply });
      continue;
    }
    if (p.kind === 'unclear') {
      const nc = Array.isArray(p.notChecked) && p.notChecked.length ? ` (not checked: ${p.notChecked.join(', ')})` : '';
      const text = `${p.reason}${nc}`;
      unsure.push({ text, words: primarySource.ownerWords, reply: primarySource.agentReply });
      for (const s of sources) unsureBy.set(s.eventId, text);
      continue;
    }
    if (p.kind === 'repeat') {
      const ruleId = typeof p.existingRuleId === 'string' ? p.existingRuleId.trim() : '';
      const m = RULE_ID_RE.exec(ruleId);
      if (!m) continue;
      const prefix = m[1];
      const lineNumber = Number(m[2]);
      if (!Number.isInteger(lineNumber) || lineNumber < 1) continue;
      const info = loadTargetInfo(files, name, bank, prefix);
      if (!info || info.isNew) continue;
      const lines = info.before.split('\n');
      if (lineNumber > lines.length) continue;
      const repeatText = stripDash(lines[lineNumber - 1]);
      if (!repeatText) continue;
      const repeatKind = p.signal === 'correction' || p.signal === 'reminder' ? p.signal : 'other';
      const repeatCause = INCIDENT_CAUSES.includes(p.cause) ? p.cause : 'unknown';
      plannedIncidents.push({
        lessonKey: `${info.targetPath}\0${repeatText.toLowerCase()}`,
        group: name,
        target: info.targetPath,
        text: repeatText,
        sourceId: primarySource.sourceId ?? null,
        evidenceRef: primarySource.evidenceRef ?? null,
        eventAt: primarySource.at ?? null,
        kind: repeatKind,
        cause: repeatCause,
      });
      continue;
    }
    if (p.kind === 'proposal') {
      const info = loadTargetInfo(files, name, bank, p.target);
      if (!info) {
        failPoint(p, `unknown or invalid target for ${p.id}: ${clipText(p.target, 80)}`, sources);
        continue;
      }

      const priorDecision = findPriorDecision(p.evidenceIds, priorDecisionsById);
      /** @type {Record<string, any> | null} */
      let effectivePriorDecision = priorDecision;
      let effectiveSources = sources;
      let reconsideration = false;
      let beforeLine = '';
      let afterLine = '';

      if (p.op === 'add') {
        const line = String(p.text ?? '').trim();
        if (!line) {
          failPoint(p, `empty add proposal for ${p.id}`, sources);
          continue;
        }
        const droppedCase = findDroppedCase(cases, line);
        if (priorDecision?.status === 'rejected' || droppedCase) {
          const rejectionAt = priorDecision?.status === 'rejected'
            ? priorDecision.at
            : (droppedCase?.droppedAt || droppedCase?.at || null);
          const afterSources = sources.filter(s => compareEventToRejection(s.at, rejectionAt) === 'after');
          if (afterSources.length === 0) {
            unsure.push({
              text: 'skipped dropped line: event time is not after rejection',
              words: primarySource.ownerWords,
              reply: primarySource.agentReply,
            });
            continue;
          }
          effectiveSources = afterSources;
          reconsideration = true;
          if (!effectivePriorDecision) {
            effectivePriorDecision = { status: 'rejected', at: rejectionAt, source: 'cases.jsonl' };
          }
        }
        if (info.target !== 'me' && !info.isNew && hasLine(info.before, line)) {
          const cleanLine = stripDash(line);
          const dupKind = p.signal === 'correction' ? 'correction' : (p.signal === 'reminder' ? 'reminder' : 'ambiguous');
          plannedIncidents.push({
            lessonKey: `${info.targetPath}\0${cleanLine.toLowerCase()}`,
            group: name,
            target: info.targetPath,
            text: cleanLine,
            sourceId: primarySource.sourceId ?? null,
            evidenceRef: primarySource.evidenceRef ?? null,
            eventAt: primarySource.at ?? null,
            kind: dupKind,
            cause: 'unknown',
          });
          continue;
        }
        beforeLine = '';
        afterLine = info.target === 'me' ? line : `- ${stripDash(line)}`;
      } else if (p.op === 'edit') {
        const oldRaw = String(p.before ?? '').trim();
        const newLine = stripDash(String(p.text ?? '')).trim();
        if (!oldRaw || !newLine) {
          failPoint(p, `empty edit proposal for ${p.id}`, sources);
          continue;
        }
        const lines = info.before.split('\n');
        const idx = findLineIndex(lines, oldRaw);
        if (idx < 0) {
          failPoint(p, `line not found for edit in ${info.label}: ${clipText(oldRaw, 120)}`, sources);
          continue;
        }
        beforeLine = lines[idx];
        afterLine = replaceLine(beforeLine, newLine);
      } else if (p.op === 'delete') {
        const oldRaw = String(p.before ?? '').trim();
        if (!oldRaw) {
          failPoint(p, `empty delete proposal for ${p.id}`, sources);
          continue;
        }
        const lines = info.before.split('\n');
        const idx = findLineIndex(lines, oldRaw);
        if (idx < 0) {
          failPoint(p, `line not found for delete in ${info.label}: ${clipText(oldRaw, 120)}`, sources);
          continue;
        }
        beforeLine = lines[idx];
        afterLine = '';
      } else {
        failPoint(p, `invalid op for ${p.id}: ${String(p.op)}`, sources);
        continue;
      }

      pendingProposals.push({ p, info, sources: effectiveSources, beforeLine, afterLine, priorDecision: effectivePriorDecision, reconsideration });
    }
  }

  for (const cand of pendingProposals) {
    const { p, info, beforeLine, afterLine, priorDecision, reconsideration } = cand;
    const rawEventIds = p.eventIds ?? [];
    const survivingSources = cand.sources.filter(s => !failedEventIds.has(s.eventId));
    if (rawEventIds.length > 0 && survivingSources.length === 0) continue;

    const primarySource = survivingSources[0] ?? cand.sources[0] ?? { ownerWords: '', agentReply: '' };
    const notChecked = Array.isArray(p.notChecked) ? p.notChecked : [];
    const recommendation = enforceRecommendation(p.answers, notChecked, p.recommendation);
    const ownerWordsClip = primarySource.ownerWords;
    const agentReplyClip = clipReply(primarySource.agentReply);
    const targets = buildProposalTargets({
      name,
      op: p.op,
      info,
      beforeLine,
      afterLine,
      guidePointer: p.guidePointer,
    });

    const formattedSources = survivingSources.map(s => ({
      ...(s.sourceId ? { sourceId: s.sourceId } : {}),
      ...(s.evidenceRef ? { evidenceRef: s.evidenceRef } : {}),
      ...(s.at ? { at: s.at } : {}),
      ...(s.repo ? { repo: s.repo } : {}),
      ...(s.session ? { session: s.session } : {}),
    }));

    const item = {
      op: p.op,
      targets,
      title: p.title,
      situation: p.situation,
      rule: p.rule,
      reason: p.reason,
      recommendation,
      answers: p.answers,
      evidenceIds: [...new Set(p.evidenceIds ?? [])],
      sources: formattedSources,
      ...(notChecked.length ? { notChecked } : {}),
      ...(priorDecision ? { priorDecision } : {}),
      ...(reconsideration ? { reconsideration: true } : {}),
      ...(info.isNew && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
      status: 'waiting',
    };
    proposalItems.push(item);

    if (info.target === 'me') {
      meProposals.push({ line: afterLine || beforeLine, words: ownerWordsClip, reply: agentReplyClip });
    } else {
      const entry = files.get(info.target);
      if (entry) {
        if (p.op === 'add') entry.text = appendLine(entry.text, afterLine);
        else if (p.op === 'edit') {
          const ls = entry.text.split('\n');
          const idx = findLineIndex(ls, beforeLine);
          if (idx >= 0) { ls[idx] = afterLine; entry.text = ls.join('\n'); }
        } else if (p.op === 'delete') {
          const ls = entry.text.split('\n');
          const idx = findLineIndex(ls, beforeLine);
          if (idx >= 0) { ls.splice(idx, 1); entry.text = ls.join('\n'); }
        }
      }
      changes.push({
        id: p.id,
        file: info.label,
        before: p.op === 'add' ? '(none)' : beforeLine,
        after: p.op === 'delete' ? '(removed)' : afterLine,
        words: ownerWordsClip,
        reply: primarySource.agentReply,
        ...(info.isNew && p.guidePointer ? { guidePointer: p.guidePointer } : {}),
      });
    }
  }

  for (const ev of events ?? []) {
    if (!failedEventIds.has(ev.id)) processedIds.add(ev.id);
  }

  return { changes, meProposals, proposalItems, facts, unsure, unsureBy, plannedIncidents, processedIds, handoffs };
}
