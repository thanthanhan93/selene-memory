// Group learn model: owns prompt rendering, request size limits and model invocation for learn runs.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, underDir } from '../../infra/fs.ts';
import { repoRoot } from '../../infra/git.ts';
import { mePath } from '../../entity/group-memory.ts';

export const DEFAULT_PROMPTS_DIR = join(ROOT, 'prompts', 'learn');
const AGY_MAX_MESSAGE_BYTES = 191580;

const LESSON_PLACEHOLDERS = new Set();
const SCAN_PLACEHOLDERS = new Set(['lesson']);
const SORT_PLACEHOLDERS = new Set(['group', 'guide_max_chars', 'lesson']);
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const ALLOWED_CLIS = new Set(['claude', 'agy']);
const HOWTO_TARGET_RE = /^howto:([a-z0-9]+(?:-[a-z0-9]+)*\.md)$/;
const POINT_KINDS = new Set(['other_group', 'fact', 'drop', 'repeat', 'unclear', 'proposal']);
const PROPOSAL_OPS = new Set(['add', 'edit', 'delete']);
const REPEAT_SIGNALS = new Set(['correction', 'reminder', 'unknown']);
const REPEAT_CAUSES = new Set(['violation', 'unknown', 'not_applicable']);
const ANSWER_VALUES = new Set(['yes', 'no', 'unknown']);

const SORT_FOLLOWUP_PROMPT = [
  'Reassess only the supplied unresolved points with the additional evidence.',
  'Return only linked events and only the supplied unresolved pointIds in each event, preserving their original ids.',
  'Use the review format with requests set to []. Reclassify using the same decision order.',
  'If no faithful change can be stated, keep unclear and explain what remains unknown.',
].join('\n');

const VALIDATION_RETRY_PROMPT = [
  'The previous response failed validation. Correct only the listed invalid records using the original input and format.',
  'Return all required ids in the requested subset exactly once. Never invent ids, quotes or evidence.',
].join('\n');

export function parseModelSpec(raw, key) {
  const value = String(raw ?? '').trim();
  const colon = value.indexOf(':');
  const cli = colon < 0 ? 'claude' : value.slice(0, colon).trim();
  const model = colon < 0 ? value : value.slice(colon + 1).trim();
  if (!ALLOWED_CLIS.has(cli)) throw new Error(`${key}: unknown CLI "${cli}" (expected claude or agy)`);
  if (!model) throw new Error(`${key}: empty model`);
  return { cli, model };
}

export function addTokens(acc, add) {
  if (!acc && !add) return null;
  const a = acc || {};
  const b = add || {};
  return {
    input: (Number(a.input) || 0) + (Number(b.input) || 0),
    output: (Number(a.output) || 0) + (Number(b.output) || 0),
    thinking: (Number(a.thinking) || 0) + (Number(b.thinking) || 0),
    cacheRead: (Number(a.cacheRead) || 0) + (Number(b.cacheRead) || 0),
    total: (Number(a.total) || 0) + (Number(b.total) || 0),
  };
}

export const clipText = (s, n = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const absentCode = code => code === 'ENOENT' || code === 'ENOTDIR';
const normKey = s => String(s ?? '').trim().replace(/^-\s+/, '').trim().replace(/\s+/g, ' ').toLowerCase();

/** @param {unknown} v @returns {v is Record<string, any>} */
const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function measureRequestBytes(cli, system, input) {
  const content = `${system}\n\n${input}`;
  if (cli === 'agy') {
    return Buffer.byteLength(JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n', 'utf8');
  }
  return Buffer.byteLength(content, 'utf8');
}

export function requestByteLimit(cli) {
  const configured = cfg('group_memory.learn_request_max_bytes');
  return cli === 'agy' ? Math.min(configured, AGY_MAX_MESSAGE_BYTES) : configured;
}

function readPromptFile(file, allowed) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (e) { throw new Error(`learn prompt ${file}: ${/** @type {Error} */ (e).message}`); }
  const text = raw.replace(/\r?\n$/, '').trimEnd();
  if (!text.trim()) throw new Error(`learn prompt ${file}: empty prompt`);
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    if (!allowed.has(m[1])) {
      throw new Error(`learn prompt ${file}: unknown placeholder {${m[1]}}`);
    }
  }
  return text;
}

export function loadLearnPrompts(promptsDir = DEFAULT_PROMPTS_DIR) {
  const lesson = readPromptFile(join(promptsDir, 'lesson.md'), LESSON_PLACEHOLDERS);
  const scan = readPromptFile(join(promptsDir, 'scan.md'), SCAN_PLACEHOLDERS).replaceAll('{lesson}', () => lesson);
  const sort = readPromptFile(join(promptsDir, 'sort.md'), SORT_PLACEHOLDERS).replaceAll('{lesson}', () => lesson);
  return { scan, sort };
}

function renderSortProse(sortProse, name, max) {
  const vars = { group: name, guide_max_chars: String(max) };
  return sortProse.replace(PLACEHOLDER_RE, (_, key) => vars[key]);
}

function sortSystem(sortProse, name, max, otherGroups = []) {
  const lines = [renderSortProse(sortProse, name, max)];
  if (otherGroups.length) {
    lines.push(`Listed other groups for other_group: ${otherGroups.join(', ')}.`);
  }
  return lines.join('\n');
}

function askClaude({ model, system, input }) {
  const cwd = mkdtempSync(join(tmpdir(), 'bank-group-ask-'));
  try {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k === 'CLAUDE_CONFIG_DIR') { env[k] = v; continue; }
      if (/^(ORCA|BANK|CLAUDE)/.test(k)) continue;
      env[k] = v;
    }
    const r = spawnSync('claude', ['-p', '--model', model, '--setting-sources', '', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json', '--system-prompt', system], { cwd, env, input, encoding: 'utf8', maxBuffer: 1 << 26, timeout: cfg('group_memory.learn_timeout_ms') });
    if (r.error) throw new Error(`claude -p failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`claude -p exit ${r.status}: ${clipText(r.stderr || r.stdout)}`);
    let j;
    try { j = JSON.parse(r.stdout); }
    catch (e) { throw new Error(`claude -p invalid JSON: ${clipText(r.stdout)} (${/** @type {Error} */ (e).message})`); }
    if (j?.is_error) throw new Error(`claude -p error: ${clipText(j.result ?? r.stdout)}`);
    return { text: String(j?.result ?? ''), cost: Number(j?.total_cost_usd) || 0 };
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }); }
    catch (e) { console.error(`bank: group learn: rm ${cwd}: ${/** @type {Error} */ (e).message}`); }
  }
}

export function askAgy({ model, system, input }) {
  const content = `${system}\n\n${input}`;
  const payload = JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n';
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > AGY_MAX_MESSAGE_BYTES) {
    throw new Error(`agy message is ${bytes} bytes (limit ${AGY_MAX_MESSAGE_BYTES})`);
  }
  const cwd = mkdtempSync(join(tmpdir(), 'bank-group-ask-'));
  try {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^(ORCA|BANK|CLAUDE)/.test(k)) continue;
      env[k] = v;
    }
    const timeoutMs = cfg('group_memory.learn_timeout_ms');
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const args = [
      '--model', model,
      '--sandbox',
      '--disable-slash-commands',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--print-timeout', `${timeoutSec}s`,
    ];
    const r = spawnSync('agy', args, { cwd, env, input: payload, encoding: 'utf8', maxBuffer: 1 << 26, timeout: timeoutMs });
    if (r.error) throw new Error(`agy failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`agy exit ${r.status}: ${clipText(r.stderr || r.stdout)}`);
    let result = null;
    for (const rawLine of String(r.stdout ?? '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); }
      catch (e) { throw new Error(`agy invalid JSON: ${clipText(line)} (${/** @type {Error} */ (e).message})`); }
      if (ev?.event === 'result') result = ev?.result && typeof ev.result === 'object' ? ev.result : null;
    }
    if (!result) throw new Error(`agy missing result event: ${clipText(r.stdout)}`);
    if (result.status !== 'SUCCESS') throw new Error(`agy error (${result.status}): ${clipText(result.error || result.response || r.stdout)}`);
    const u = result.usage || {};
    const tokens = {
      input: Number(u.input_tokens) || 0,
      output: Number(u.output_tokens) || 0,
      thinking: Number(u.thinking_tokens) || 0,
      cacheRead: Number(u.cache_read_tokens) || 0,
      total: Number(u.total_tokens) || 0,
    };
    return { text: String(result.response ?? ''), cost: 0, tokens };
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }); }
    catch (e) { console.error(`bank: group learn: rm ${cwd}: ${/** @type {Error} */ (e).message}`); }
  }
}

const ASK_BY_CLI = { claude: askClaude, agy: askAgy };

export function askModel({ cli, model, system, input }) {
  if (!Object.hasOwn(ASK_BY_CLI, cli)) throw new Error(`unknown CLI "${cli}" (expected claude or agy)`);
  return ASK_BY_CLI[cli]({ model, system, input });
}

export function buildInGroup(group) {
  const repos = group.repos.map(r => realOrSelf(resolve(r)));
  const bots = group.bots.map(b => realOrSelf(resolve(b)));
  return cwd => {
    if (!cwd) return false;
    const c = realOrSelf(String(cwd));
    const main = repoRoot(c);
    const mc = main ? realOrSelf(main) : '';
    if (repos.some(r => underDir(c, r) || (mc !== '' && mc === r))) return true;
    return bots.some(b => underDir(c, b));
  };
}

function makeRepoLabel(group) {
  const bots = group.bots.map(b => realOrSelf(resolve(b)));
  return cwd => {
    const c = realOrSelf(String(cwd || ''));
    if (bots.some(b => underDir(c, b))) return 'bot';
    return basename(c) || 'bot';
  };
}

/** @param {string} text @param {string[]} expectedIds */
export function parseScanNdjson(text, expectedIds) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, errors: ['scan returned empty output'] };
  if (raw.includes('```')) return { ok: false, errors: ['scan output must not contain Markdown fences'] };
  if (raw.startsWith('[')) return { ok: false, errors: ['scan output must be NDJSON, not a JSON array'] };

  const expected = new Set(expectedIds);
  const seen = new Set();
  const errors = [];
  const results = [];
  const lines = raw.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); }
    catch { errors.push(`line ${i + 1}: invalid JSON`); continue; }
    if (!isPlainObject(obj)) { errors.push(`line ${i + 1}: expected JSON object`); continue; }
    const { id, result, reason } = obj;
    if (typeof id !== 'string' || !id) { errors.push(`line ${i + 1}: missing string id`); continue; }
    if (!expected.has(id)) { errors.push(`line ${i + 1}: unknown id ${id}`); continue; }
    if (seen.has(id)) { errors.push(`line ${i + 1}: duplicate id ${id}`); continue; }
    if (result !== 'keep' && result !== 'skip') { errors.push(`id ${id}: invalid result ${String(result)}`); continue; }
    if (typeof reason !== 'string') { errors.push(`id ${id}: reason must be a string`); continue; }
    if (result === 'skip' && reason !== '') { errors.push(`id ${id}: skip must have empty reason`); continue; }
    if (result === 'keep' && !reason.trim()) { errors.push(`id ${id}: keep must have non-empty reason`); continue; }
    seen.add(id);
    results.push({ id, result, reason: reason.trim() });
  }

  for (const id of expectedIds) {
    if (!seen.has(id)) errors.push(`missing id ${id}`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, results };
}

function splitScanChunks(messages, buildLine, cli, system) {
  const maxItems = cfg('group_memory.learn_scan_batch_size');
  const limit = requestByteLimit(cli);
  const chunks = [];
  const oversized = [];
  let current = [];

  const flush = () => {
    if (!current.length) return;
    chunks.push(current);
    current = [];
  };

  for (const m of messages) {
    const line = buildLine(m);
    const next = [...current, m];
    const nextInput = next.map(buildLine).join('\n');
    if (current.length > 0 && (next.length > maxItems || measureRequestBytes(cli, system, nextInput) > limit)) {
      flush();
    }
    const singleBytes = measureRequestBytes(cli, system, line);
    if (singleBytes > limit) {
      oversized.push({ m, bytes: singleBytes, limit });
      continue;
    }
    current.push(m);
  }
  flush();
  return { chunks, oversized };
}

export async function scanMessages({ messages, group, ask, scanProse, scanSpec = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model') }) {
  const repoLabel = makeRepoLabel(group);
  const maxRetries = cfg('group_memory.learn_validation_retries');
  const flags = [];
  const unprocessed = [];
  const system = scanProse;
  let cost = 0;
  let tokens = null;
  let hasCost = false;

  const buildLine = m => JSON.stringify({
    id: String(m.n),
    source: m.cli,
    repo: repoLabel(m.cwd),
    ownerMessage: oneLine(m.msg),
    precedingReply: oneLine(m.before),
  });

  const { chunks, oversized } = splitScanChunks(messages, buildLine, scanSpec.cli, system);
  for (const o of oversized) {
    const reason = `oversized scan request (${o.bytes} bytes > limit ${o.limit})`;
    console.error(`bank: group learn: ${reason} for event ${o.m.n}`);
    unprocessed.push({ n: o.m.n, code: 'oversized_singleton', words: o.m.msg, reason });
  }

  for (const chunk of chunks) {
    const expectedIds = chunk.map(m => String(m.n));
    const byId: Map<string, any> = new Map(chunk.map(m => [String(m.n), m]));
    const baseInput = chunk.map(buildLine).join('\n');
    let parsed = null;
    let lastErrors = [];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const input = attempt === 0
        ? baseInput
        : `${baseInput}\n\n${VALIDATION_RETRY_PROMPT}\nValidation errors:\n${lastErrors.map(e => `- ${e}`).join('\n')}`;
      if (measureRequestBytes(scanSpec.cli, system, input) > requestByteLimit(scanSpec.cli)) {
        lastErrors = ['retry prompt exceeds request byte limit'];
        break;
      }
      const res = await ask({ cli: scanSpec.cli, model: scanSpec.model, system, input });
      const callCost = Number(res?.cost) || 0;
      cost += callCost;
      if (res?.tokens) tokens = addTokens(tokens, res.tokens);
      if (!res?.tokens || callCost > 0) hasCost = true;
      const attemptParsed = parseScanNdjson(res?.text, expectedIds);
      if (attemptParsed.ok) {
        parsed = attemptParsed;
        break;
      }
      lastErrors = attemptParsed.errors;
    }

    if (!parsed) {
      const reason = `scan validation failed: ${lastErrors.join('; ')}`;
      console.error(`bank: group learn: ${reason}`);
      for (const m of chunk) {
        unprocessed.push({ n: m.n, code: 'validation_failed', words: m.msg, reason });
      }
      continue;
    }

    for (const r of parsed.results) {
      if (r.result !== 'keep') continue;
      const m = byId.get(r.id);
      flags.push({ n: m.n, words: m.msg, lesson: r.reason });
    }
  }
  return { flags, unprocessed, cost, tokens, hasCost };
}

function validateProposalPoint(p, { targetIds, group, errors }) {
  if (!PROPOSAL_OPS.has(p.op)) errors.push(`point ${p.id}: invalid op ${String(p.op)}`);
  if (typeof p.target !== 'string' || !p.target) {
    errors.push(`point ${p.id}: proposal target is required`);
  } else if (!targetIds.has(p.target)) {
    const m = HOWTO_TARGET_RE.exec(p.target);
    if (!m) {
      errors.push(`point ${p.id}: unknown or invalid target ${p.target}`);
    } else {
      const file = m[1];
      const expectedSuffix = `, read ~/bank/groups/${group}/howto/${file} first.`;
      if (typeof p.guidePointer !== 'string' || !p.guidePointer.startsWith('- When ') || !p.guidePointer.endsWith(expectedSuffix)) {
        errors.push(`point ${p.id}: new howto target ${p.target} requires guidePointer matching "- When <situation>, read ~/bank/groups/${group}/howto/${file} first."`);
      }
    }
  }
  if (typeof p.before !== 'string') errors.push(`point ${p.id}: before must be a string`);
  else if (p.op === 'add' && p.before !== '') errors.push(`point ${p.id}: add proposal must have empty before`);
  else if ((p.op === 'edit' || p.op === 'delete') && !p.before.trim()) errors.push(`point ${p.id}: ${p.op} proposal must have non-empty before`);

  if (typeof p.text !== 'string') errors.push(`point ${p.id}: text must be a string`);
  else if (p.op === 'delete' && p.text !== '') errors.push(`point ${p.id}: delete proposal must have empty text`);
  else if ((p.op === 'add' || p.op === 'edit') && !p.text.trim()) errors.push(`point ${p.id}: ${p.op} proposal must have non-empty text`);

  if (!Array.isArray(p.answers) || p.answers.length !== 4 || !p.answers.every(a => ANSWER_VALUES.has(a))) {
    errors.push(`point ${p.id}: answers must be a 4-element array of yes|no|unknown`);
  }
  for (const field of ['title', 'situation', 'rule']) {
    if (typeof p[field] !== 'string' || !p[field].trim()) {
      errors.push(`point ${p.id}: ${field} must be a non-empty string`);
    }
  }
  if (p.recommendation !== 'accept' && p.recommendation !== 'reject') {
    errors.push(`point ${p.id}: recommendation must be accept or reject`);
  } else if (Array.isArray(p.answers) && p.answers.length === 4) {
    const allYes = p.answers.every(a => a === 'yes');
    if (p.recommendation === 'accept' && !allYes) {
      errors.push(`point ${p.id}: recommendation cannot be accept unless all four answers are yes`);
    }
    if (p.recommendation === 'reject' && allYes) {
      errors.push(`point ${p.id}: recommendation must be accept when all four answers are yes`);
    }
  }
}

/**
 * @param {string} text
 * @param {{
 *   eventIds: string[],
 *   evidenceIds: Set<string>,
 *   eventRefByEventId?: Map<string, string>,
 *   nonEventEvidenceIds?: Set<string>,
 *   catalogIds?: Set<string>,
 *   ruleIds: Set<string>,
 *   targetIds: Set<string>,
 *   group: string,
 *   otherGroups: string[],
 *   inboxEventIds: Set<string>,
 *   allowFollowup: boolean,
 *   unresolvedPointIds?: Set<string> | null,
 * }} ctx
 */
export function parseSortResponse(text, ctx) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, errors: ['sort returned empty output'] };
  if (raw.includes('```')) return { ok: false, errors: ['sort output must not contain Markdown fences'] };

  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { return { ok: false, errors: [`sort output is not valid JSON: ${/** @type {Error} */ (e).message}`] }; }
  if (!isPlainObject(obj)) return { ok: false, errors: ['sort output must be a single JSON object'] };
  if (!Array.isArray(obj.events) || !Array.isArray(obj.points) || !Array.isArray(obj.requests)) {
    return { ok: false, errors: ['sort output must contain events, points, and requests arrays'] };
  }

  const errors = [];
  const otherGroupSet = new Set(ctx.otherGroups);
  const catalogIds = ctx.catalogIds ?? ctx.evidenceIds;
  const expectedEventSet = new Set(ctx.eventIds);

  /** @type {Map<string, Set<string>>} */
  const pointToEventIds = new Map();
  for (const ev of obj.events) {
    if (!isPlainObject(ev) || typeof ev.id !== 'string' || !expectedEventSet.has(ev.id) || !Array.isArray(ev.pointIds)) continue;
    for (const pid of ev.pointIds) {
      if (typeof pid !== 'string' || !pid) continue;
      let set = pointToEventIds.get(pid);
      if (!set) { set = new Set(); pointToEventIds.set(pid, set); }
      set.add(ev.id);
    }
  }

  const eventRefByEventId = ctx.eventRefByEventId;
  const nonEventEvidenceIds = ctx.nonEventEvidenceIds;

  const pointsById = new Map();
  for (let i = 0; i < obj.points.length; i++) {
    const p = obj.points[i];
    if (!isPlainObject(p)) { errors.push(`points[${i}]: must be an object`); continue; }
    if (typeof p.id !== 'string' || !p.id) { errors.push(`points[${i}]: missing string id`); continue; }
    if (pointsById.has(p.id)) { errors.push(`duplicate point id ${p.id}`); continue; }
    if (ctx.unresolvedPointIds && !ctx.unresolvedPointIds.has(p.id)) {
      errors.push(`unexpected resolved point id ${p.id} in follow-up response`);
      continue;
    }
    if (!POINT_KINDS.has(p.kind)) { errors.push(`point ${p.id}: invalid kind ${String(p.kind)}`); continue; }
    if (!Array.isArray(p.evidenceIds) || !p.evidenceIds.every(id => typeof id === 'string')) {
      errors.push(`point ${p.id}: evidenceIds must be an array of strings`);
    } else {
      const linkedEventIds = pointToEventIds.get(p.id) ?? new Set();
      const linkedEventRefs = new Set();
      if (eventRefByEventId) {
        for (const eid of linkedEventIds) {
          const ref = eventRefByEventId.get(eid);
          if (ref) linkedEventRefs.add(ref);
        }
      }
      for (const evId of p.evidenceIds) {
        if (!ctx.evidenceIds.has(evId)) {
          errors.push(`point ${p.id}: unknown evidenceId ${evId}`);
        } else if (eventRefByEventId && nonEventEvidenceIds && !nonEventEvidenceIds.has(evId) && !linkedEventRefs.has(evId)) {
          errors.push(`point ${p.id}: evidenceId ${evId} is not linked to this point's events`);
        }
      }
    }
    if (typeof p.reason !== 'string' || !p.reason.trim()) {
      errors.push(`point ${p.id}: reason must be a non-empty string`);
    }
    if (p.kind === 'other_group') {
      if (typeof p.group !== 'string' || !otherGroupSet.has(p.group)) {
        errors.push(`point ${p.id}: other_group must name a listed group`);
      }
    } else if (p.kind === 'repeat') {
      if (!REPEAT_SIGNALS.has(p.signal)) {
        errors.push(`point ${p.id}: repeat signal must be correction|reminder|unknown`);
      }
      if (p.cause !== undefined && p.cause !== null && !REPEAT_CAUSES.has(p.cause)) {
        errors.push(`point ${p.id}: repeat cause must be violation|unknown|not_applicable`);
      }
      if (p.existingRuleId !== null && (typeof p.existingRuleId !== 'string' || !ctx.ruleIds.has(p.existingRuleId))) {
        errors.push(`point ${p.id}: repeat existingRuleId must be a supplied rule id or null`);
      }
    } else if (p.kind === 'proposal') {
      validateProposalPoint(p, { targetIds: ctx.targetIds, group: ctx.group, errors });
    }
    pointsById.set(p.id, p);
  }

  if (ctx.unresolvedPointIds) {
    for (const pid of ctx.unresolvedPointIds) {
      if (!pointsById.has(pid)) errors.push(`missing unresolved point id ${pid}`);
    }
  }

  const seenEventIds = new Set();
  const referencedPointIds = new Set();
  const normalizedEvents = [];
  for (let i = 0; i < obj.events.length; i++) {
    const ev = obj.events[i];
    if (!isPlainObject(ev)) { errors.push(`events[${i}]: must be an object`); continue; }
    if (typeof ev.id !== 'string' || !ev.id) { errors.push(`events[${i}]: missing string id`); continue; }
    if (!expectedEventSet.has(ev.id)) { errors.push(`events[${i}]: unknown event id ${ev.id}`); continue; }
    if (seenEventIds.has(ev.id)) { errors.push(`duplicate event id ${ev.id}`); continue; }
    if (!Array.isArray(ev.pointIds) || ev.pointIds.length === 0 || !ev.pointIds.every(pid => typeof pid === 'string' && pid)) {
      errors.push(`event ${ev.id}: pointIds must be a non-empty array of strings`);
      continue;
    }
    const localSeen = new Set();
    for (const pid of ev.pointIds) {
      if (localSeen.has(pid)) errors.push(`event ${ev.id}: duplicate pointId ${pid}`);
      localSeen.add(pid);
      const pt = pointsById.get(pid);
      if (!pt) { errors.push(`event ${ev.id}: unknown pointId ${pid}`); continue; }
      if (pt.kind === 'other_group' && ctx.inboxEventIds.has(ev.id)) {
        errors.push(`event ${ev.id}: other_group is not allowed for inbox event`);
      }
      referencedPointIds.add(pid);
    }
    seenEventIds.add(ev.id);
    normalizedEvents.push({ id: ev.id, pointIds: [...ev.pointIds] });
  }

  for (const eid of ctx.eventIds) {
    if (!seenEventIds.has(eid)) errors.push(`missing event id ${eid}`);
  }
  for (const pid of pointsById.keys()) {
    if (!referencedPointIds.has(pid)) errors.push(`orphan point id ${pid}`);
  }

  const normalizedRequests = [];
  if (!ctx.allowFollowup && obj.requests.length > 0) {
    errors.push('requests must be empty when follow-up is not allowed');
  } else {
    for (let i = 0; i < obj.requests.length; i++) {
      const req = obj.requests[i];
      if (!isPlainObject(req)) { errors.push(`requests[${i}]: must be an object`); continue; }
      const { pointId, evidenceId, question } = req;
      if (typeof pointId !== 'string' || !pointsById.has(pointId)) {
        errors.push(`requests[${i}]: unknown pointId ${String(pointId)}`);
        continue;
      }
      if (pointsById.get(pointId).kind !== 'unclear') {
        errors.push(`requests[${i}]: pointId ${pointId} must be a provisional unclear point`);
      }
      if (typeof evidenceId !== 'string' || !catalogIds.has(evidenceId)) {
        errors.push(`requests[${i}]: unknown catalog evidenceId ${String(evidenceId)}`);
      }
      if (typeof question !== 'string' || !question.trim()) {
        errors.push(`requests[${i}]: question must be a non-empty string`);
      }
      normalizedRequests.push({ pointId, evidenceId, question: String(question).trim() });
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, events: normalizedEvents, points: [...pointsById.values()], requests: normalizedRequests };
}

function readBotFiles(group) {
  const out = [];
  for (const bot of group.bots) {
    for (const file of ['SOUL.md', 'MEMORY.md']) {
      const path = join(resolve(bot), file);
      try { out.push({ path, file, text: readFileSync(path, 'utf8') }); }
      catch (e) {
        if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) continue;
        console.error(`bank: group learn: ${path}: ${/** @type {Error} */ (e).message}`);
      }
    }
  }
  return out;
}

function buildRuleIds(files, meText) {
  const ruleIds = new Set();
  const rulesList = [];
  const addLines = (prefix, content) => {
    const lines = String(content ?? '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith('- ')) continue;
      const id = `${prefix}#L${i + 1}`;
      ruleIds.add(id);
      rulesList.push({ id, target: prefix, text: trimmed });
    }
  };
  addLines('me', meText);
  for (const [target, entry] of files.entries()) {
    addLines(target, entry.text);
  }
  return { ruleIds, rulesList };
}

const ALLOWED_REPO_DOCS = ['AGENTS.md', 'CLAUDE.md'];

function readRepoDocFiles(group) {
  const out = [];
  const seenRepos = new Set();
  const seenHashes = new Set();
  for (const rawRepo of group.repos ?? []) {
    if (typeof rawRepo !== 'string' || !rawRepo.trim()) continue;
    let repoReal;
    try { repoReal = realpathSync(resolve(rawRepo)); }
    catch { continue; }
    if (seenRepos.has(repoReal)) continue;
    seenRepos.add(repoReal);
    for (const file of ALLOWED_REPO_DOCS) {
      const candidate = join(repoReal, file);
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      let real;
      try { real = realpathSync(candidate); }
      catch { continue; }
      if (!underDir(real, repoReal)) continue;
      let text;
      try { text = readFileSync(real, 'utf8'); }
      catch (e) {
        console.error(`bank: group learn: ${candidate}: ${/** @type {Error} */ (e).message}`);
        continue;
      }
      const trimmed = text.trim();
      if (!trimmed) continue;
      const hash = createHash('sha256').update(trimmed).digest('hex');
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      out.push({ repo: basename(repoReal) || 'repo', path: candidate, file, text: trimmed });
    }
  }
  return out;
}

function buildEvidenceCatalog({ meText, files, botFiles, repoDocs = [] }) {
  /** @type {Map<string, { id: string, label: string, text: string }>} */
  const catalog = new Map();
  catalog.set('cat:me', { id: 'cat:me', label: 'me.md', text: meText });
  for (const [target, entry] of files.entries()) {
    const id = `cat:${target}`;
    catalog.set(id, { id, label: entry.label, text: entry.text });
  }
  for (let i = 0; i < botFiles.length; i++) {
    const bf = botFiles[i];
    const id = `cat:bot:${i}:${bf.file}`;
    catalog.set(id, { id, label: `${bf.file} (${bf.path})`, text: bf.text });
  }
  for (let i = 0; i < repoDocs.length; i++) {
    const rd = repoDocs[i];
    const id = `cat:repo:${i}:${rd.file}`;
    catalog.set(id, { id, label: `repo ${rd.repo}/${rd.file}`, text: rd.text });
  }
  return catalog;
}

function buildSortEventRecord(m, flag, repoLabel) {
  const id = String(m.n);
  return {
    id,
    source: m.cli,
    sourceId: m.sourceId ?? null,
    evidenceRef: m.evidenceRef ?? id,
    repo: repoLabel(m.cwd),
    at: m.at ?? m.d ?? '',
    ownerMessage: oneLine(m.msg),
    precedingReply: oneLine(m.before),
    scanReason: oneLine(flag.lesson),
    isInbox: false,
  };
}

function buildInboxEventRecord(it, name) {
  return {
    id: it.id,
    source: 'inbox',
    sourceId: it.sourceId ?? (it.sourceEventId ? `inbox:${it.session ?? 'unknown'}:${it.sourceEventId}` : it.id),
    evidenceRef: it.evidenceRef ?? it.id,
    repo: name,
    at: it.at ?? '',
    ownerMessage: oneLine(it.text),
    precedingReply: '',
    scanReason: 'inbox entry',
    isInbox: true,
  };
}

function buildSortInput({ fixedSections, eventsChunk, catalogEntries, extraEvidence = [], followupNote = '' }) {
  const sections = [...fixedSections];
  if (catalogEntries.length) {
    sections.push(`# evidence catalog (request by id if needed)\n${catalogEntries.map(c => `- ${c.id}: ${c.label}`).join('\n')}`);
  }
  if (extraEvidence.length) {
    sections.push(`# additional evidence\n${extraEvidence.map(e => `## ${e.id} (${e.label})\n${e.text}`).join('\n\n')}`);
  }
  sections.push(`# events\n${eventsChunk.map(ev => JSON.stringify({
    id: ev.id,
    source: ev.source,
    evidenceId: ev.evidenceRef,
    repo: ev.repo,
    at: ev.at,
    ownerMessage: ev.ownerMessage,
    precedingReply: ev.precedingReply,
    note: ev.scanReason,
  })).join('\n')}`);
  if (followupNote) sections.push(followupNote);
  return sections.join('\n\n');
}

function splitSortChunks(allEvents, makeInput, cli, system) {
  const maxItems = cfg('group_memory.learn_sort_max_items');
  const limit = requestByteLimit(cli);
  const chunks = [];
  const oversized = [];
  let current = [];

  const flush = () => {
    if (!current.length) return;
    chunks.push(current);
    current = [];
  };

  for (const ev of allEvents) {
    const next = [...current, ev];
    if (current.length > 0 && (next.length > maxItems || measureRequestBytes(cli, system, makeInput(next)) > limit)) {
      flush();
    }
    const singleBytes = measureRequestBytes(cli, system, makeInput([ev]));
    if (singleBytes > limit) {
      oversized.push({ ev, bytes: singleBytes, limit });
      continue;
    }
    current.push(ev);
  }
  flush();
  return { chunks, oversized };
}

function mergeProposalPointsAcrossChunks(points, eventLinksByPoint) {
  const out = [];
  const proposalByKey = new Map();
  for (const p of points) {
    if (p.kind !== 'proposal') {
      out.push({ ...p, eventIds: [...(eventLinksByPoint.get(p.id) ?? [])] });
      continue;
    }
    const key = [
      p.op,
      p.target,
      normKey(p.before),
      normKey(p.text),
      normKey(p.guidePointer ?? ''),
    ].join('\0');
    const existing = proposalByKey.get(key);
    if (!existing) {
      const merged = {
        ...p,
        evidenceIds: [...new Set(p.evidenceIds ?? [])],
        notChecked: [...new Set(p.notChecked ?? [])],
        eventIds: [...new Set(eventLinksByPoint.get(p.id) ?? [])],
      };
      proposalByKey.set(key, merged);
      out.push(merged);
      continue;
    }
    existing.evidenceIds = [...new Set([...existing.evidenceIds, ...(p.evidenceIds ?? [])])];
    existing.notChecked = [...new Set([...existing.notChecked, ...(p.notChecked ?? [])])];
    existing.eventIds = [...new Set([...existing.eventIds, ...(eventLinksByPoint.get(p.id) ?? [])])];
    if (existing.notChecked.length > 0 || p.recommendation === 'reject') {
      existing.recommendation = 'reject';
    }
  }
  return out;
}

export async function sortDirectives({
  name,
  bank,
  group,
  messages,
  flags,
  inboxItems,
  files,
  cases,
  ask,
  otherGroups = [],
  priorDecisions = [],
  sortProse,
  sortSpec = parseModelSpec(cfg('group_memory.learn_sort_model'), 'group_memory.learn_sort_model'),
}) {
  const byN = new Map(messages.map(m => [m.n, m]));
  const repoLabel = makeRepoLabel(group);
  const mp = mePath(bank);
  const meText = existsSync(mp) ? readFileSync(mp, 'utf8').trim() : '';
  const botFiles = readBotFiles(group);
  const repoDocs = readRepoDocFiles(group);
  const catalog = buildEvidenceCatalog({ meText, files, botFiles, repoDocs });
  const catalogEntries = [...catalog.values()].map(({ id, label }) => ({ id, label }));
  const catalogIds = new Set(catalog.keys());
  const { ruleIds } = buildRuleIds(files, meText);
  const targetIds = new Set(['me', ...files.keys()]);

  const groupPrefix = `groups/${name}/`;
  const decisionIds = new Set();
  const decisionLines = [];
  for (const d of priorDecisions) {
    if (!d || typeof d.day !== 'string' || !Number.isInteger(d.number)) continue;
    const targets = Array.isArray(d.targets) ? d.targets : [];
    const relevant = targets.some(t => t?.group === name || t?.target === 'me.md' || String(t?.target ?? '').startsWith(groupPrefix));
    if (!relevant) continue;
    const id = `dec:${d.day}#${d.number}`;
    decisionIds.add(id);
    const first = targets[0] ?? {};
    const atSuffix = typeof d.decision?.at === 'string' && d.decision.at ? ` at=${d.decision.at}` : '';
    decisionLines.push(`- ${id} [${d.decision?.status ?? 'waiting'}${atSuffix}] ${d.op} ${first.target ?? ''}: ${oneLine(first.text || first.before)}`);
  }

  const droppedLines = [];
  const droppedSeen = new Set();
  for (const c of cases) {
    if (!c || c.status !== 'dropped') continue;
    for (const field of [c.lesson, c.text]) {
      if (typeof field !== 'string' || !field.trim()) continue;
      const key = field.trim();
      if (droppedSeen.has(key)) continue;
      droppedSeen.add(key);
      droppedLines.push(key);
    }
  }

  const fixedSections = [
    `# me.md\n${meText || '(empty)'}`,
    `# guide.md\n${files.get('guide')?.text.trim() || '(empty)'}`,
  ];
  const howtoBlocks = [...files.values()].filter(e => e.target !== 'guide').map(e => `# ${e.label}\n${e.text.trim() || '(empty)'}`);
  if (howtoBlocks.length) fixedSections.push(`# howto files\n${howtoBlocks.join('\n\n')}`);
  fixedSections.push(`# dropped lines\n${droppedLines.length ? droppedLines.map(l => `- ${l}`).join('\n') : '(none)'}`);
  if (decisionLines.length) fixedSections.push(`# prior decisions\n${decisionLines.join('\n')}`);
  for (const b of botFiles) {
    fixedSections.push(`# bot file ${b.path} (read only)\n${b.text.trim() || '(empty)'}`);
  }
  const maxEvidenceBytes = cfg('group_memory.learn_evidence_max_bytes');
  let includedRepoBytes = 0;
  for (let i = 0; i < repoDocs.length; i++) {
    const rd = repoDocs[i];
    const section = `# repo doc ${rd.repo}/${rd.file} (read only)\n${rd.text}`;
    const bytes = Buffer.byteLength(section, 'utf8');
    if (includedRepoBytes + bytes <= maxEvidenceBytes) {
      fixedSections.push(section);
      includedRepoBytes += bytes;
    }
  }

  const allEvents = [
    ...flags.map(f => buildSortEventRecord(byN.get(f.n) || { n: f.n, msg: f.words, cli: 'claude', cwd: '', before: '' }, f, repoLabel)),
    ...inboxItems.map(it => buildInboxEventRecord(it, name)),
  ];

  const max = cfg('group_memory.guide_max_chars');
  const maxRetries = cfg('group_memory.learn_validation_retries');
  const maxFollowupRounds = cfg('group_memory.learn_followup_max_rounds');
  const system = sortSystem(sortProse, name, max, otherGroups);
  const limit = requestByteLimit(sortSpec.cli);

  let cost = 0;
  let tokens = null;
  let hasCost = false;
  const unprocessed = [];
  const allChunkEvents = [];
  const allChunkPoints = [];
  const eventLinksByPoint = new Map();

  const recordUsage = res => {
    const callCost = Number(res?.cost) || 0;
    cost += callCost;
    if (res?.tokens) tokens = addTokens(tokens, res.tokens);
    if (!res?.tokens || callCost > 0) hasCost = true;
  };

  const makeChunkInput = chunk => buildSortInput({ fixedSections, eventsChunk: chunk, catalogEntries });
  const { chunks, oversized } = splitSortChunks(allEvents, makeChunkInput, sortSpec.cli, system);
  for (const o of oversized) {
    const reason = `oversized sort request (${o.bytes} bytes > limit ${o.limit})`;
    console.error(`bank: group learn: ${reason} for event ${o.ev.id}`);
    unprocessed.push({ id: o.ev.id, code: 'oversized_singleton', words: o.ev.ownerMessage, reason });
  }

  const runValidatedCall = async (baseInput, parseCtx) => {
    let lastErrors = [];
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const input = attempt === 0
        ? baseInput
        : `${baseInput}\n\n${VALIDATION_RETRY_PROMPT}\nValidation errors:\n${lastErrors.map(e => `- ${e}`).join('\n')}`;
      if (measureRequestBytes(sortSpec.cli, system, input) > limit) {
        lastErrors = ['retry prompt exceeds request byte limit'];
        break;
      }
      const res = await ask({ cli: sortSpec.cli, model: sortSpec.model, system, input });
      recordUsage(res);
      const parsed = parseSortResponse(res?.text, parseCtx);
      if (parsed.ok) return { ok: true, parsed };
      lastErrors = parsed.errors;
    }
    return { ok: false, errors: lastErrors };
  };

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const eventIds = chunk.map(ev => ev.id);
    const inboxEventIds = new Set(chunk.filter(ev => ev.isInbox).map(ev => ev.id));
    const nonEventEvidenceIds = new Set([...catalogIds, ...decisionIds]);
    const eventRefByEventId = new Map(chunk.map(ev => [ev.id, ev.evidenceRef]));
    const evidenceIds = new Set(nonEventEvidenceIds);
    for (const ev of chunk) evidenceIds.add(ev.evidenceRef);

    const baseInput = makeChunkInput(chunk);
    const first = await runValidatedCall(baseInput, {
      eventIds,
      evidenceIds,
      eventRefByEventId,
      nonEventEvidenceIds,
      catalogIds,
      ruleIds,
      targetIds,
      group: name,
      otherGroups,
      inboxEventIds,
      allowFollowup: maxFollowupRounds > 0,
    });

    if (!first.ok) {
      const reason = `sort validation failed: ${first.errors.join('; ')}`;
      console.error(`bank: group learn: ${reason}`);
      for (const ev of chunk) {
        unprocessed.push({ id: ev.id, code: 'validation_failed', words: ev.ownerMessage, reason });
      }
      continue;
    }

    /** @type {Map<string, string[]>} */
    const notCheckedByPoint = new Map();
    const eventsById = new Map(first.parsed.events.map(e => [e.id, { id: e.id, pointIds: [...e.pointIds] }]));
    const pointsById = new Map(first.parsed.points.map(p => [p.id, { ...p }]));

    if (first.parsed.requests.length > 0 && maxFollowupRounds > 0) {
      const selectedEvidence = [];
      const includedEvidenceIds = new Set();
      let usedEvidenceBytes = 0;

      const requestedUniqueIds = [...new Set(first.parsed.requests.map(r => r.evidenceId))];
      const unresolvedPointIds = new Set(first.parsed.requests.map(r => r.pointId));
      const linkedChunkEvents = chunk.filter(ev => {
        const mapped = eventsById.get(ev.id);
        return mapped && mapped.pointIds.some(pid => unresolvedPointIds.has(pid));
      });

      const makeFollowupEvents = () => linkedChunkEvents.map(ev => {
        const mapped = eventsById.get(ev.id);
        const onlyUnresolved = mapped.pointIds.filter(pid => unresolvedPointIds.has(pid));
        return { ...ev, unresolvedPointIds: onlyUnresolved };
      });
      const followupEventsMeta = makeFollowupEvents();
      const followupNote = [
        SORT_FOLLOWUP_PROMPT,
        `Unresolved points per event: ${JSON.stringify(followupEventsMeta.map(e => ({ id: e.id, pointIds: e.unresolvedPointIds })))}`,
      ].join('\n');

      for (const evId of requestedUniqueIds) {
        const cat = catalog.get(evId);
        if (!cat) continue;
        const entryText = cat.text || '(empty)';
        const entryBytes = Buffer.byteLength(`## ${cat.id} (${cat.label})\n${entryText}`, 'utf8');
        const nextList = [...selectedEvidence, { id: cat.id, label: cat.label, text: entryText }];
        const probeInput = buildSortInput({
          fixedSections,
          eventsChunk: followupEventsMeta,
          catalogEntries: [],
          extraEvidence: nextList,
          followupNote,
        });
        if (usedEvidenceBytes + entryBytes > maxEvidenceBytes || measureRequestBytes(sortSpec.cli, system, probeInput) > limit) {
          for (const req of first.parsed.requests) {
            if (req.evidenceId !== evId) continue;
            const list = notCheckedByPoint.get(req.pointId) ?? [];
            list.push(`${evId} (exceeds evidence or request byte limit)`);
            notCheckedByPoint.set(req.pointId, list);
          }
          continue;
        }
        selectedEvidence.push({ id: cat.id, label: cat.label, text: entryText });
        includedEvidenceIds.add(evId);
        usedEvidenceBytes += entryBytes;
      }

      if (selectedEvidence.length > 0) {
        const followupEventIds = linkedChunkEvents.map(ev => ev.id);
        const followupInput = buildSortInput({
          fixedSections,
          eventsChunk: followupEventsMeta,
          catalogEntries: [],
          extraEvidence: selectedEvidence,
          followupNote,
        });
        const followup = await runValidatedCall(followupInput, {
          eventIds: followupEventIds,
          evidenceIds,
          eventRefByEventId,
          nonEventEvidenceIds,
          catalogIds,
          ruleIds,
          targetIds,
          group: name,
          otherGroups,
          inboxEventIds,
          allowFollowup: false,
          unresolvedPointIds,
        });
        if (followup.ok) {
          for (const fp of followup.parsed.points) {
            pointsById.set(fp.id, { ...fp });
          }
        } else {
          for (const pid of unresolvedPointIds) {
            const list = notCheckedByPoint.get(pid) ?? [];
            list.push(`follow-up validation failed: ${followup.errors.join('; ')}`);
            notCheckedByPoint.set(pid, list);
          }
        }
      }
    }

    const prefix = chunks.length > 1 ? `c${cIdx}:` : '';
    const remapId = pid => `${prefix}${pid}`;
    for (const [origPid, pt] of pointsById.entries()) {
      const globalPid = remapId(origPid);
      const notChecked = [...new Set([...(pt.notChecked ?? []), ...(notCheckedByPoint.get(origPid) ?? [])])];
      const nextPt = { ...pt, id: globalPid, ...(notChecked.length ? { notChecked } : {}) };
      if (nextPt.kind === 'proposal' && notChecked.length > 0) {
        nextPt.recommendation = 'reject';
      }
      allChunkPoints.push(nextPt);
    }
    for (const ev of eventsById.values()) {
      const mappedPointIds = ev.pointIds.map(remapId);
      allChunkEvents.push({ id: ev.id, pointIds: mappedPointIds });
      for (const pid of mappedPointIds) {
        let set = eventLinksByPoint.get(pid);
        if (!set) { set = new Set(); eventLinksByPoint.set(pid, set); }
        set.add(ev.id);
      }
    }
  }

  const mergedPoints = mergeProposalPointsAcrossChunks(allChunkPoints, eventLinksByPoint);
  return { events: allChunkEvents, points: mergedPoints, unprocessed, cost, tokens, hasCost };
}
