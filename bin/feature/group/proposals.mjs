// Group proposals: handles the explain, decide and proposals subcommands.
import { readFileSync } from 'node:fs';
import { BANK } from '../../infra/roots.mjs';
import { usageError } from '../../infra/help.mjs';
import {
  PROPOSAL_STATUSES,
  explainProposals,
  hydrateProposal,
  readDayProposals,
  listProposalDays,
  listProposalsByFile,
} from '../../entity/learn-proposals.mjs';
import { applyDecisionsBatch } from '../../entity/learn-decisions.mjs';

const EXPLAIN_USAGE = 'usage: bank group explain --day <YYYY-MM-DD> [--file <path>]';
const DECIDE_USAGE = `usage: bank group decide --day <YYYY-MM-DD> --status <${PROPOSAL_STATUSES.join('|')}> --numbers <n,...> [--reason <text>] [--at <iso>]`;
const PROPOSALS_USAGE = 'usage: bank group proposals [--days | --day <YYYY-MM-DD> | --file <target>] [--json]';

/** @param {string} raw */
function parseEntriesInput(raw) {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('explain input is empty');
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('expected JSON array or JSONL');
    return parsed;
  }
  const out = [];
  const lines = trimmed.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); }
    catch (e) { throw new Error(`input line ${i + 1}: invalid JSON: ${/** @type {Error} */ (e).message}`); }
    out.push(obj);
  }
  return out;
}

/** @param {string[]} args */
function parseExplainArgs(args) {
  let day = '';
  let file = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--day') {
      if (i + 1 >= args.length) return { error: 'bank: group explain: --day needs YYYY-MM-DD' };
      day = args[++i];
    } else if (a === '--file') {
      if (i + 1 >= args.length) return { error: 'bank: group explain: --file needs a path' };
      file = args[++i];
    } else {
      return { error: `bank: group explain: unknown argument ${a}` };
    }
  }
  if (!day) return { error: EXPLAIN_USAGE };
  return { day, file };
}

/** @param {string[]} args */
function parseDecideArgs(args) {
  let day = '';
  let status = '';
  let numbersRaw = '';
  let reason;
  let at;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--day') {
      if (i + 1 >= args.length) return { error: 'bank: group decide: --day needs YYYY-MM-DD' };
      day = args[++i];
    } else if (a === '--status') {
      if (i + 1 >= args.length) return { error: 'bank: group decide: --status needs a value' };
      status = args[++i];
    } else if (a === '--numbers') {
      if (i + 1 >= args.length) return { error: 'bank: group decide: --numbers needs a comma-separated list' };
      numbersRaw = args[++i];
    } else if (a === '--reason') {
      if (i + 1 >= args.length) return { error: 'bank: group decide: --reason needs text' };
      reason = args[++i];
    } else if (a === '--at') {
      if (i + 1 >= args.length) return { error: 'bank: group decide: --at needs an ISO time' };
      at = args[++i];
    } else {
      return { error: `bank: group decide: unknown argument ${a}` };
    }
  }
  if (!day || !status || !numbersRaw) return { error: DECIDE_USAGE };
  const parts = numbersRaw.split(',').map(s => s.trim()).filter(Boolean);
  const numbers = parts.map(s => /^\d+$/.test(s) ? Number(s) : NaN);
  if (!numbers.length || numbers.some(n => !Number.isInteger(n) || n < 1)) {
    return { error: `bank: group decide: invalid --numbers ${numbersRaw}` };
  }
  return { day, status, numbers, reason, at };
}

/** @param {string[]} args */
function parseProposalsArgs(args) {
  let mode = '';
  let day = '';
  let file = '';
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--days') {
      if (mode && mode !== 'days') return { error: PROPOSALS_USAGE };
      mode = 'days';
    } else if (a === '--day') {
      if (i + 1 >= args.length) return { error: 'bank: group proposals: --day needs YYYY-MM-DD' };
      if (mode && mode !== 'day') return { error: PROPOSALS_USAGE };
      mode = 'day';
      day = args[++i];
    } else if (a === '--file') {
      if (i + 1 >= args.length) return { error: 'bank: group proposals: --file needs a target path' };
      if (mode && mode !== 'file') return { error: PROPOSALS_USAGE };
      mode = 'file';
      file = args[++i];
    } else if (a === '--json') {
      json = true;
    } else {
      return { error: `bank: group proposals: unknown argument ${a}` };
    }
  }
  return { mode: mode || 'days', day, file, json };
}

/** @param {string[]} args @param {{ bank?: string, stdin?: string }} [opts] */
export function runExplain(args = [], { bank = BANK, stdin } = {}) {
  const parsed = parseExplainArgs(args);
  if (parsed.error) { console.error(usageError('group', parsed.error)); return 2; }
  try {
    const raw = parsed.file ? readFileSync(parsed.file, 'utf8') : (stdin ?? readFileSync(0, 'utf8'));
    const entries = parseEntriesInput(raw);
    explainProposals(parsed.day, entries, { bank });
    console.log(`explained ${entries.length} proposal(s) for ${parsed.day}`);
    return 0;
  } catch (e) {
    console.error(usageError('group', `bank: group explain: ${/** @type {Error} */ (e).message}`));
    return 2;
  }
}

/** @param {string[]} args @param {{ bank?: string }} [opts] */
export function runDecide(args = [], { bank = BANK } = {}) {
  const parsed = parseDecideArgs(args);
  if (parsed.error) { console.error(usageError('group', parsed.error)); return 2; }
  try {
    const batch = applyDecisionsBatch(parsed.day, {
      numbers: parsed.numbers,
      status: parsed.status,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      ...(parsed.at !== undefined ? { at: parsed.at } : {}),
    }, { bank });
    for (const r of batch.results) {
      if (r.ok) console.log(`#${r.number}: ${r.status}`);
      else console.error(`#${r.number}: error: ${r.message}`);
    }
    if (!batch.ok) return 2;
    return 0;
  } catch (e) {
    console.error(usageError('group', `bank: group decide: ${/** @type {Error} */ (e).message}`));
    return 2;
  }
}

function formatProposalLine(p, includeDay) {
  const head = p.targets?.[0] ?? {};
  const targetNames = [...new Set((p.targets ?? []).map(t => t.target).filter(Boolean))].join(',');
  const prefix = includeDay ? `${p.day} ` : '';
  const targetPart = includeDay ? '' : `${targetNames} `;
  return `${prefix}#${p.number} [${p.decision?.status ?? 'waiting'}] ${p.op} ${targetPart}${p.title || head.text || head.before || ''}`;
}

/** @param {string[]} args @param {{ bank?: string }} [opts] */
export function runProposals(args = [], { bank = BANK } = {}) {
  const parsed = parseProposalsArgs(args);
  if (parsed.error) { console.error(usageError('group', parsed.error)); return 2; }
  try {
    if (parsed.mode === 'days') {
      const days = listProposalDays({ bank });
      if (parsed.json) console.log(JSON.stringify(days));
      else if (!days.length) console.log('no proposals');
      else for (const d of days) console.log(`${d.day}\t${d.count} total\t${d.waiting} waiting`);
      return 0;
    }
    if (parsed.mode === 'day') {
      const proposals = readDayProposals(parsed.day, { bank }).map(p => hydrateProposal(p, bank));
      if (parsed.json) console.log(JSON.stringify(proposals));
      else for (const p of proposals) console.log(formatProposalLine(p, false));
      return 0;
    }
    const proposals = listProposalsByFile(parsed.file, { bank }).map(p => hydrateProposal(p, bank));
    if (parsed.json) console.log(JSON.stringify(proposals));
    else if (!proposals.length) console.log('no proposals');
    else for (const p of proposals) console.log(formatProposalLine(p, true));
    return 0;
  } catch (e) {
    console.error(usageError('group', `bank: group proposals: ${/** @type {Error} */ (e).message}`));
    return 2;
  }
}
