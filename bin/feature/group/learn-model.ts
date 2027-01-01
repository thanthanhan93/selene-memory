// Group learn model: owns prompt rendering, request size limits and model invocation for learn runs.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from '../../infra/roots.ts';
import { cfg } from '../../infra/config.ts';
import { realOrSelf, underDir } from '../../infra/fs.ts';
import { repoRoot } from '../../infra/git.ts';
import { existingPath, mePath, parseCaseRow, type GroupConfig } from '../../entity/group-memory.ts';
import { classifyCorrectionIncident } from '../../entity/learn-incidents.ts';
import { resolveDecisionHistory } from '../../entity/learn-proposals.ts';
import { normalizeSection } from '../../entity/rule-text.ts';

export const DEFAULT_PROMPTS_DIR = join(ROOT, 'prompts', 'learn');
const AGY_MAX_MESSAGE_BYTES = 191580;
// Adapter protocol: adapters/agy/bank.ts reads this variable to skip SessionStart context for Learning calls.
const LEARN_AGY_SIGNAL_ENV = 'SELENE_LEARN_AGY';

const LESSON_PLACEHOLDERS = new Set<string>();
const SCAN_PLACEHOLDERS = new Set<string>(['lesson']);
const SORT_PLACEHOLDERS = new Set<string>(['group', 'guide_max_chars', 'lesson']);
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const HOWTO_TARGET_RE = /^howto:([a-z0-9]+(?:-[a-z0-9]+)*\.md)$/;
const POINT_KINDS = new Set<string>(['other_group', 'fact', 'drop', 'repeat', 'unclear', 'proposal']);
const PROPOSAL_OPS = new Set<string>(['add', 'edit', 'delete']);
const REPEAT_SIGNALS = new Set<string>(['correction', 'reminder', 'unknown']);
const REPEAT_CAUSES = new Set<string>(['violation', 'unknown', 'not_applicable']);
const ANSWER_VALUES = new Set<unknown>(['yes', 'no', 'unknown']);

export type LearnCli = 'claude' | 'agy';
export interface ModelSpec { cli: LearnCli; model: string }
export interface Tokens { input: number; output: number; thinking: number; cacheRead: number; total: number }
export interface AskInput { cli: string; model: string; system: string; input: string }
export interface AskResult { text?: unknown; cost?: number; tokens?: Tokens | null }
export type AskFn = (req: AskInput) => Promise<AskResult> | AskResult;
export type MessageCli = 'claude' | 'opencode' | 'agy';
export type MessageProvenance = 'owner' | 'machine' | 'unknown';
export interface LearnMessage {
  n: number;
  ms?: number;
  d?: string;
  cli: MessageCli;
  cwd?: string;
  before?: string;
  msg: string;
  sid?: string;
  legacySids?: string[];
  sourceId?: string;
  sourceEventId?: string;
  session?: string | null;
  provenance?: MessageProvenance;
  provenanceReason?: string;
  at?: string | null;
  evidenceRef?: string;
}
export interface LearnInboxItem {
  id: string;
  at?: string;
  text: string;
  line?: string;
  idx?: number;
  source?: string;
  sourceId?: string;
  sourceEventId?: string | null;
  session?: string | null;
  repo?: string | null;
  provenance?: string | null;
  evidenceRef?: string;
}
export interface LearnFile { target: string; path: string; label: string; before: string; text: string }
export interface EvidenceEntry { id: string; label: string; text: string }
export interface ScanPick { pages: string[]; repos: string[] }
export interface ScanFlag extends ScanPick { n: number; words: string; lesson: string }
export interface ScanUnprocessed { n: number; code: string; words: string; reason: string }
export interface SortEventInput extends Partial<ScanPick> {
  id: string;
  source: string;
  sourceId?: string | null;
  evidenceRef: string;
  repo: string;
  at: string;
  ownerMessage: string;
  precedingReply: string;
  scanReason: string;
  isInbox: boolean;
  unresolvedPointIds?: string[];
}
export interface SortEvent { id: string; pointIds: string[] }
export interface SortRequest { pointId: string; evidenceId: string; question: string }
export interface SortPoint {
  id: string;
  kind: string;
  reason: string;
  evidenceIds?: unknown[];
  notChecked?: string[];
  op?: string;
  target?: string;
  before?: string;
  text?: string;
  section?: string;
  guidePointer?: string;
  answers?: unknown[];
  title?: string;
  situation?: string;
  rule?: string;
  recommendation?: string;
  group?: string;
  existingRuleId?: string | null;
  signal?: string;
  cause?: string;
  eventIds?: string[];
  [key: string]: unknown;
}
export interface SortCtx {
  eventIds: string[];
  evidenceIds: Set<string>;
  eventRefByEventId?: Map<string, string>;
  nonEventEvidenceIds?: Set<string>;
  catalogIds?: Set<string>;
  ruleIds: Set<string>;
  targetIds: Set<string>;
  group: string;
  otherGroups: string[];
  inboxEventIds: Set<string>;
  allowFollowup: boolean;
  unresolvedPointIds?: Set<string> | null;
}
export interface SortUnprocessed { id: string; code: string; words?: string; reason: string }
export interface SortResult {
  events: SortEvent[];
  points: SortPoint[];
  unprocessed: SortUnprocessed[];
  cost: number;
  tokens: Tokens | null;
  hasCost: boolean;
  checkedCorrectionIds: string[];
}
export interface PriorDecision {
  day?: unknown;
  number?: unknown;
  targets?: unknown;
  decision?: { status?: unknown; at?: unknown };
  op?: unknown;
}
export interface PriorDecisionTarget { group?: string; target?: string; text?: string; before?: string }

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

export function parseModelSpec(raw: unknown, key: string): ModelSpec {
  const value = String(raw ?? '').trim();
  const colon = value.indexOf(':');
  const cli = colon < 0 ? 'claude' : value.slice(0, colon).trim();
  const model = colon < 0 ? value : value.slice(colon + 1).trim();
  if (cli !== 'claude' && cli !== 'agy') throw new Error(`${key}: unknown CLI "${cli}" (expected claude or agy)`);
  if (!model) throw new Error(`${key}: empty model`);
  return { cli, model };
}

export function addTokens(acc: Partial<Tokens> | null | undefined, add: Partial<Tokens> | null | undefined): Tokens | null {
  if (!acc && !add) return null;
  const a: Partial<Tokens> = acc || {};
  const b: Partial<Tokens> = add || {};
  return {
    input: (Number(a.input) || 0) + (Number(b.input) || 0),
    output: (Number(a.output) || 0) + (Number(b.output) || 0),
    thinking: (Number(a.thinking) || 0) + (Number(b.thinking) || 0),
    cacheRead: (Number(a.cacheRead) || 0) + (Number(b.cacheRead) || 0),
    total: (Number(a.total) || 0) + (Number(b.total) || 0),
  };
}

export const clipText = (s: unknown, n: number = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const absentCode = (code: unknown) => code === 'ENOENT' || code === 'ENOTDIR';
const normKey = (s: unknown) => String(s ?? '').trim().replace(/^-\s+/, '').trim().replace(/\s+/g, ' ').toLowerCase();

const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function measureRequestBytes(cli: string, system: string, input: string): number {
  const content = `${system}\n\n${input}`;
  if (cli === 'agy') {
    return Buffer.byteLength(JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n', 'utf8');
  }
  return Buffer.byteLength(content, 'utf8');
}

export function requestByteLimit(cli: string): number {
  const configured = cfg('group_memory.learn_request_max_bytes');
  return cli === 'agy' ? Math.min(configured, AGY_MAX_MESSAGE_BYTES) : configured;
}

function readPromptFile(file: string, allowed: Set<string>): string {
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); }
  catch (e) { throw new Error(`learn prompt ${file}: ${(e as Error).message}`); }
  const text = raw.replace(/\r?\n$/, '').trimEnd();
  if (!text.trim()) throw new Error(`learn prompt ${file}: empty prompt`);
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    if (!allowed.has(m[1])) {
      throw new Error(`learn prompt ${file}: unknown placeholder {${m[1]}}`);
    }
  }
  return text;
}

export function loadLearnPrompts(promptsDir: string = DEFAULT_PROMPTS_DIR): { scan: string; sort: string } {
  const lesson = readPromptFile(join(promptsDir, 'lesson.md'), LESSON_PLACEHOLDERS);
  const scan = readPromptFile(join(promptsDir, 'scan.md'), SCAN_PLACEHOLDERS).replaceAll('{lesson}', () => lesson);
  const sort = readPromptFile(join(promptsDir, 'sort.md'), SORT_PLACEHOLDERS).replaceAll('{lesson}', () => lesson);
  return { scan, sort };
}

function renderSortProse(sortProse: string, name: string, max: number): string {
  const vars: Record<string, string> = { group: name, guide_max_chars: String(max) };
  return sortProse.replace(PLACEHOLDER_RE, (_, key: string) => vars[key] ?? '');
}

function sortSystem(sortProse: string, name: string, max: number, otherGroups: string[] = []): string {
  const lines = [renderSortProse(sortProse, name, max)];
  if (otherGroups.length) {
    lines.push(`Listed other groups for other_group: ${otherGroups.join(', ')}.`);
  }
  return lines.join('\n');
}

function askClaude({ model, system, input }: { model: string; system: string; input: string }): { text: string; cost: number } {
  const cwd = mkdtempSync(join(tmpdir(), 'bank-group-ask-'));
  try {
    const env: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k === 'CLAUDE_CONFIG_DIR') { env[k] = v; continue; }
      if (/^(ORCA|BANK|CLAUDE)/.test(k)) continue;
      env[k] = v;
    }
    const r = spawnSync('claude', ['-p', '--model', model, '--setting-sources', '', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json', '--system-prompt', system], { cwd, env, input, encoding: 'utf8', maxBuffer: 1 << 26, timeout: cfg('group_memory.learn_timeout_ms') });
    if (r.error) throw new Error(`claude -p failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`claude -p exit ${r.status}: ${clipText(r.stderr || r.stdout)}`);
    let j: unknown;
    try { j = JSON.parse(r.stdout); }
    catch (e) { throw new Error(`claude -p invalid JSON: ${clipText(r.stdout)} (${(e as Error).message})`); }
    const rec = isPlainObject(j) ? j : {};
    if (rec.is_error) throw new Error(`claude -p error: ${clipText(rec.result ?? r.stdout)}`);
    return { text: String(rec.result ?? ''), cost: Number(rec.total_cost_usd) || 0 };
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }); }
    catch (e) { console.error(`bank: group learn: rm ${cwd}: ${(e as Error).message}`); }
  }
}

export function askAgy({ model, system, input }: { model: string; system: string; input: string }): { text: string; cost: number; tokens: Tokens } {
  const content = `${system}\n\n${input}`;
  const payload = JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n';
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > AGY_MAX_MESSAGE_BYTES) {
    throw new Error(`agy message is ${bytes} bytes (limit ${AGY_MAX_MESSAGE_BYTES})`);
  }
  const cwd = mkdtempSync(join(tmpdir(), 'bank-group-ask-'));
  try {
    const env: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^(ORCA|BANK|CLAUDE)/.test(k)) continue;
      env[k] = v;
    }
    env[LEARN_AGY_SIGNAL_ENV] = '1';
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
    let result: Record<string, unknown> | null = null;
    for (const rawLine of String(r.stdout ?? '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev: unknown;
      try { ev = JSON.parse(line); }
      catch (e) { throw new Error(`agy invalid JSON: ${clipText(line)} (${(e as Error).message})`); }
      if (isPlainObject(ev) && ev.event === 'result') result = isPlainObject(ev.result) ? ev.result : null;
    }
    if (!result) throw new Error(`agy missing result event: ${clipText(r.stdout)}`);
    if (result.status !== 'SUCCESS') throw new Error(`agy error (${String(result.status)}): ${clipText(result.error || result.response || r.stdout)}`);
    const u = isPlainObject(result.usage) ? result.usage : {};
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
    catch (e) { console.error(`bank: group learn: rm ${cwd}: ${(e as Error).message}`); }
  }
}

const ASK_BY_CLI: Record<LearnCli, (req: { model: string; system: string; input: string }) => AskResult> = { claude: askClaude, agy: askAgy };

export function askModel({ cli, model, system, input }: AskInput): AskResult {
  if (cli !== 'claude' && cli !== 'agy') throw new Error(`unknown CLI "${cli}" (expected claude or agy)`);
  return ASK_BY_CLI[cli]({ model, system, input });
}

export function buildInGroup(group: GroupConfig): (cwd?: string) => boolean {
  const repos = group.repos.map(r => existingPath(resolve(r))).filter(r => r !== '');
  const bots = group.bots.map(b => existingPath(resolve(b))).filter(b => b !== '');
  return cwd => {
    if (!cwd) return false;
    const c = realOrSelf(String(cwd));
    const main = repoRoot(c);
    const mc = main ? realOrSelf(main) : '';
    if (repos.some(r => underDir(c, r) || (mc !== '' && mc === r))) return true;
    return bots.some(b => underDir(c, b));
  };
}

function makeRepoLabel(group: GroupConfig): (cwd?: string | null) => string {
  const bots = group.bots.map(b => realOrSelf(resolve(b)));
  return cwd => {
    const c = realOrSelf(String(cwd || ''));
    if (bots.some(b => underDir(c, b))) return 'bot';
    return basename(c) || 'bot';
  };
}

export interface TopicOption { name: string; line: string }

function groupTopicPages(files: Map<string, LearnFile>): string[] {
  return [...files.keys()].filter(k => k.startsWith('howto:')).map(k => k.slice('howto:'.length)).sort();
}

export function groupTopicOptions(files: Map<string, LearnFile>): TopicOption[] {
  const guideLines = (files.get('guide')?.before ?? '').split(/\r?\n/);
  return groupTopicPages(files).map(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const backtick = `\`${name}\``;
    const boundary = new RegExp(`(?<![\\w/.-])${escaped}(?![\\w.-])`);
    const matched = guideLines.find(l => l.includes(backtick)) ?? guideLines.find(l => boundary.test(l));
    const line = matched?.trim().replace(/^- /, '').trim();
    return { name, line: line || name };
  });
}

function dedupeTopicOptions(topics: Array<string | TopicOption>): TopicOption[] {
  const seen = new Set<string>();
  const out: TopicOption[] = [];
  for (const t of topics) {
    const opt: TopicOption = typeof t === 'string' ? { name: t, line: t } : { name: t.name, line: t.line };
    const key = `${opt.name}\0${opt.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(opt);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.line.localeCompare(b.line));
}

export function groupRepoLabels(group: GroupConfig): string[] {
  const out: string[] = [];
  for (const raw of group.repos ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let real: string;
    try { real = realpathSync(resolve(raw)); }
    catch { real = realOrSelf(resolve(raw)); }
    const label = basename(real) || 'repo';
    if (!out.includes(label)) out.push(label);
  }
  return out.sort();
}

export interface ScanParsed extends ScanPick { id: string; result: 'keep' | 'skip'; reason: string }
export type ScanParseResult = { ok: true; results: ScanParsed[] } | { ok: false; errors: string[] };

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');

function pickOfferedNames(raw: string[], offered: Set<string>, kind: string, id: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of raw) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!offered.has(name)) {
      console.error(`bank: group learn: scan dropped ${kind} ${name} for event ${id}: not in the offered list`);
      continue;
    }
    out.push(name);
  }
  return out;
}

export function parseScanNdjson(text: unknown, expectedIds: string[], offered: { pages: string[]; repos: string[] }): ScanParseResult {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, errors: ['scan returned empty output'] };
  if (raw.includes('```')) return { ok: false, errors: ['scan output must not contain Markdown fences'] };
  if (raw.startsWith('[')) return { ok: false, errors: ['scan output must be NDJSON, not a JSON array'] };

  const expected = new Set(expectedIds);
  const offeredPages = new Set(offered.pages);
  const offeredRepos = new Set(offered.repos);
  const maxPages = cfg('group_memory.learn_scan_pages_max');
  const seen = new Set<string>();
  const errors: string[] = [];
  const results: ScanParsed[] = [];
  const lines = raw.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj: unknown;
    try { obj = JSON.parse(line); }
    catch { errors.push(`line ${i + 1}: invalid JSON`); continue; }
    if (!isPlainObject(obj)) { errors.push(`line ${i + 1}: expected JSON object`); continue; }
    const { id, result, reason, pages, repos } = obj;
    if (typeof id !== 'string' || !id) { errors.push(`line ${i + 1}: missing string id`); continue; }
    if (!expected.has(id)) { errors.push(`line ${i + 1}: unknown id ${id}`); continue; }
    if (seen.has(id)) { errors.push(`line ${i + 1}: duplicate id ${id}`); continue; }
    if (result !== 'keep' && result !== 'skip') { errors.push(`id ${id}: invalid result ${String(result)}`); continue; }
    if (typeof reason !== 'string') { errors.push(`id ${id}: reason must be a string`); continue; }
    if (result === 'skip' && reason !== '') { errors.push(`id ${id}: skip must have empty reason`); continue; }
    if (result === 'keep' && !reason.trim()) { errors.push(`id ${id}: keep must have non-empty reason`); continue; }
    if (!isStringArray(pages)) { errors.push(`id ${id}: pages must be an array of strings`); continue; }
    if (!isStringArray(repos)) { errors.push(`id ${id}: repos must be an array of strings`); continue; }
    if (result === 'skip' && (pages.length > 0 || repos.length > 0)) {
      errors.push(`id ${id}: skip must use empty pages and repos`);
      continue;
    }
    const pickedPages = pickOfferedNames(pages, offeredPages, 'page', id).slice(0, Math.max(0, maxPages));
    const pickedRepos = pickOfferedNames(repos, offeredRepos, 'repo', id);
    seen.add(id);
    results.push({ id, result, reason: reason.trim(), pages: pickedPages, repos: pickedRepos });
  }

  for (const id of expectedIds) {
    if (!seen.has(id)) errors.push(`missing id ${id}`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, results };
}

function splitRequestChunks<M>(items: M[], buildInput: (chunk: M[]) => string, maxItems: number, cli: string, system: string): { chunks: M[][]; oversized: Array<{ item: M; bytes: number; limit: number }> } {
  const limit = requestByteLimit(cli);
  const chunks: M[][] = [];
  const oversized: Array<{ item: M; bytes: number; limit: number }> = [];
  let current: M[] = [];

  const flush = () => {
    if (!current.length) return;
    chunks.push(current);
    current = [];
  };

  for (const item of items) {
    const next = [...current, item];
    if (current.length > 0 && (next.length > maxItems || measureRequestBytes(cli, system, buildInput(next)) > limit)) {
      flush();
    }
    const singleBytes = measureRequestBytes(cli, system, buildInput([item]));
    if (singleBytes > limit) {
      oversized.push({ item, bytes: singleBytes, limit });
      continue;
    }
    current.push(item);
  }
  flush();
  return { chunks, oversized };
}

interface ScanItem { id: string; inbox: boolean; message?: LearnMessage; line: string }

export async function scanMessages({ messages, inboxItems = [], group, topics = [], repos = [], ask, scanProse, scanSpec = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model') }: {
  messages: LearnMessage[];
  inboxItems?: LearnInboxItem[];
  group: GroupConfig;
  topics?: Array<string | TopicOption>;
  repos?: string[];
  ask: AskFn;
  scanProse: string;
  scanSpec?: ModelSpec;
}): Promise<{ flags: ScanFlag[]; inboxPicks: Map<string, ScanPick>; unprocessed: ScanUnprocessed[]; cost: number; tokens: Tokens | null; hasCost: boolean }> {
  const repoLabel = makeRepoLabel(group);
  const maxRetries = cfg('group_memory.learn_validation_retries');
  const flags: ScanFlag[] = [];
  const inboxPicks = new Map<string, ScanPick>();
  const unprocessed: ScanUnprocessed[] = [];
  const system = scanProse;
  let cost = 0;
  let tokens: Tokens | null = null;
  let hasCost = false;

  const messageLine = (m: LearnMessage) => JSON.stringify({
    id: String(m.n),
    source: m.cli,
    repo: repoLabel(m.cwd),
    ownerMessage: oneLine(m.msg),
    precedingReply: oneLine(m.before),
  });
  const inboxLine = (it: LearnInboxItem) => JSON.stringify({
    id: it.id,
    source: 'inbox',
    repo: group.name,
    ownerMessage: oneLine(it.text),
    precedingReply: '',
  });

  const items: ScanItem[] = [
    ...messages.map(m => ({ id: String(m.n), inbox: false, message: m, line: messageLine(m) })),
    ...inboxItems.map(it => ({ id: it.id, inbox: true, line: inboxLine(it) })),
  ];
  const topicOptions = dedupeTopicOptions(topics);
  const topicNames = [...new Set(topicOptions.map(t => t.name))];
  const topicsHeader = topicOptions.length ? topicOptions.map(t => `- ${t.line}`).join('\n') : '(none)';
  const reposHeader = repos.length ? repos.map(r => `- ${r}`).join('\n') : '(none)';
  const buildInput = (chunk: ScanItem[]) => `# Topics\n${topicsHeader}\n# Repos\n${reposHeader}\n\n${chunk.map(i => i.line).join('\n')}`;

  const { chunks, oversized } = splitRequestChunks(items, buildInput, cfg('group_memory.learn_scan_batch_size'), scanSpec.cli, system);
  for (const o of oversized) {
    const reason = `oversized scan request (${o.bytes} bytes > limit ${o.limit})`;
    console.error(`bank: group learn: ${reason} for event ${o.item.id}`);
    if (o.item.inbox) { inboxPicks.set(o.item.id, { pages: [], repos: [] }); continue; }
    unprocessed.push({ n: o.item.message!.n, code: 'oversized_singleton', words: o.item.message!.msg, reason });
  }

  for (const chunk of chunks) {
    const expectedIds = chunk.map(i => i.id);
    const byId = new Map<string, ScanItem>(chunk.map(i => [i.id, i]));
    const baseInput = buildInput(chunk);
    let parsed: Extract<ScanParseResult, { ok: true }> | null = null;
    let lastErrors: string[] = [];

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
      const attemptParsed = parseScanNdjson(res?.text, expectedIds, { pages: topicNames, repos });
      if ('errors' in attemptParsed) {
        lastErrors = attemptParsed.errors;
        continue;
      }
      parsed = attemptParsed;
      break;
    }

    if (!parsed) {
      const reason = `scan failed: ${lastErrors.join('; ')}`;
      console.error(`bank: group learn: ${reason}`);
      for (const item of chunk) {
        if (item.inbox) { inboxPicks.set(item.id, { pages: [], repos: [] }); continue; }
        unprocessed.push({ n: item.message!.n, code: 'validation_failed', words: item.message!.msg, reason });
      }
      continue;
    }

    for (const r of parsed.results) {
      const item = byId.get(r.id);
      if (!item) continue;
      if (item.inbox) { inboxPicks.set(r.id, { pages: r.pages, repos: r.repos }); continue; }
      if (r.result !== 'keep' || !item.message) continue;
      flags.push({ n: item.message.n, words: item.message.msg, lesson: r.reason, pages: r.pages, repos: r.repos });
    }
  }
  return { flags, inboxPicks, unprocessed, cost, tokens, hasCost };
}

function validateProposalPoint(p: SortPoint, { targetIds, group, errors }: { targetIds: Set<string>; group: string; errors: string[] }) {
  if (typeof p.op !== 'string' || !PROPOSAL_OPS.has(p.op)) errors.push(`point ${p.id}: invalid op ${String(p.op)}`);
  if (typeof p.target !== 'string' || !p.target) {
    errors.push(`point ${p.id}: proposal target is required`);
  } else if (!targetIds.has(p.target)) {
    const m = HOWTO_TARGET_RE.exec(p.target);
    if (!m) {
      errors.push(`point ${p.id}: unknown or invalid target ${p.target}`);
    } else {
      const file = m[1];
      const prefix = '- When ';
      const expectedSuffix = `, read \`${file}\` first.`;
      const situation = typeof p.guidePointer === 'string' && p.guidePointer.length > prefix.length + expectedSuffix.length
        ? p.guidePointer.slice(prefix.length, p.guidePointer.length - expectedSuffix.length)
        : '';
      if (
        typeof p.guidePointer !== 'string'
        || /[\r\n]/.test(p.guidePointer)
        || !p.guidePointer.startsWith(prefix)
        || !p.guidePointer.endsWith(expectedSuffix)
        || !situation.trim()
      ) {
        errors.push(`point ${p.id}: new howto target ${p.target} requires guidePointer matching "- When <situation>, read \`${file}\` first."`);
      }
    }
  }
  if (typeof p.before !== 'string') errors.push(`point ${p.id}: before must be a string`);
  else if (p.op === 'add' && p.before !== '') errors.push(`point ${p.id}: add proposal must have empty before`);
  else if ((p.op === 'edit' || p.op === 'delete') && !p.before.trim()) errors.push(`point ${p.id}: ${p.op} proposal must have non-empty before`);

  if (typeof p.text !== 'string') errors.push(`point ${p.id}: text must be a string`);
  else if (p.op === 'delete' && p.text !== '') errors.push(`point ${p.id}: delete proposal must have empty text`);
  else if ((p.op === 'add' || p.op === 'edit') && !p.text.trim()) errors.push(`point ${p.id}: ${p.op} proposal must have non-empty text`);

  if (p.op === 'add') {
    if (typeof p.section !== 'string' || !normalizeSection(p.section)) {
      errors.push(`point ${p.id}: add proposal requires a non-empty section`);
    }
  } else if (p.op === 'edit' || p.op === 'delete') {
    if (typeof p.section !== 'string' || !normalizeSection(p.section)) {
      errors.push(`point ${p.id}: ${p.op} proposal requires a non-empty section`);
    }
  } else if (p.section !== undefined && p.section !== null) {
    if (typeof p.section !== 'string') errors.push(`point ${p.id}: section must be a string`);
    else if (!normalizeSection(p.section)) errors.push(`point ${p.id}: section must be a non-empty string`);
  }

  if (!Array.isArray(p.answers) || p.answers.length !== 4 || !p.answers.every(a => ANSWER_VALUES.has(a))) {
    errors.push(`point ${p.id}: answers must be a 4-element array of yes|no|unknown`);
  }
  for (const field of ['title', 'situation', 'rule'] as const) {
    const value = p[field];
    if (typeof value !== 'string' || !value.trim()) {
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

export type SortParseResult = { ok: true; events: SortEvent[]; points: SortPoint[]; requests: SortRequest[] } | { ok: false; errors: string[] };

export function parseSortResponse(text: unknown, ctx: SortCtx): SortParseResult {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, errors: ['sort returned empty output'] };
  if (raw.includes('```')) return { ok: false, errors: ['sort output must not contain Markdown fences'] };

  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (e) { return { ok: false, errors: [`sort output is not valid JSON: ${(e as Error).message}`] }; }
  if (!isPlainObject(parsed)) return { ok: false, errors: ['sort output must be a single JSON object'] };
  const eventItems = parsed.events;
  const pointItems = parsed.points;
  const requestItems = parsed.requests;
  if (!Array.isArray(eventItems) || !Array.isArray(pointItems) || !Array.isArray(requestItems)) {
    return { ok: false, errors: ['sort output must contain events, points, and requests arrays'] };
  }

  const errors: string[] = [];
  const otherGroupSet = new Set(ctx.otherGroups);
  const catalogIds = ctx.catalogIds ?? ctx.evidenceIds;
  const expectedEventSet = new Set(ctx.eventIds);

  const pointToEventIds: Map<string, Set<string>> = new Map();
  for (const ev of eventItems) {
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

  const pointsById = new Map<string, SortPoint>();
  for (let i = 0; i < pointItems.length; i++) {
    const p = pointItems[i];
    if (!isPlainObject(p)) { errors.push(`points[${i}]: must be an object`); continue; }
    if (typeof p.id !== 'string' || !p.id) { errors.push(`points[${i}]: missing string id`); continue; }
    if (pointsById.has(p.id)) { errors.push(`duplicate point id ${p.id}`); continue; }
    if (ctx.unresolvedPointIds && !ctx.unresolvedPointIds.has(p.id)) {
      errors.push(`unexpected resolved point id ${p.id} in follow-up response`);
      continue;
    }
    if (typeof p.kind !== 'string' || !POINT_KINDS.has(p.kind)) { errors.push(`point ${p.id}: invalid kind ${String(p.kind)}`); continue; }
    if (!Array.isArray(p.evidenceIds) || !p.evidenceIds.every((id: unknown) => typeof id === 'string')) {
      errors.push(`point ${p.id}: evidenceIds must be an array of strings`);
    } else {
      const evidenceIds = p.evidenceIds as string[];
      const linkedEventIds = pointToEventIds.get(p.id) ?? new Set<string>();
      const linkedEventRefs = new Set<string>();
      if (eventRefByEventId) {
        for (const eid of linkedEventIds) {
          const ref = eventRefByEventId.get(eid);
          if (ref) linkedEventRefs.add(ref);
        }
      }
      for (const evId of evidenceIds) {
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
      if (typeof p.signal !== 'string' || !REPEAT_SIGNALS.has(p.signal)) {
        errors.push(`point ${p.id}: repeat signal must be correction|reminder|unknown`);
      }
      if (p.cause !== undefined && p.cause !== null && (typeof p.cause !== 'string' || !REPEAT_CAUSES.has(p.cause))) {
        errors.push(`point ${p.id}: repeat cause must be violation|unknown|not_applicable`);
      }
      if (p.existingRuleId !== null && (typeof p.existingRuleId !== 'string' || !ctx.ruleIds.has(p.existingRuleId))) {
        errors.push(`point ${p.id}: repeat existingRuleId must be a supplied rule id or null`);
      }
    } else {
      if (p.signal !== undefined && p.signal !== null && (typeof p.signal !== 'string' || !REPEAT_SIGNALS.has(p.signal))) {
        errors.push(`point ${p.id}: signal must be correction|reminder|unknown`);
      }
      if (p.kind === 'proposal') {
        validateProposalPoint(p as SortPoint, { targetIds: ctx.targetIds, group: ctx.group, errors });
        if (typeof p.section === 'string') {
          const section = normalizeSection(p.section);
          if (section) p.section = section;
        }
      }
    }
    pointsById.set(p.id, p as SortPoint);
  }

  if (ctx.unresolvedPointIds) {
    for (const pid of ctx.unresolvedPointIds) {
      if (!pointsById.has(pid)) errors.push(`missing unresolved point id ${pid}`);
    }
  }

  const seenEventIds = new Set<string>();
  const referencedPointIds = new Set<string>();
  const normalizedEvents: SortEvent[] = [];
  for (let i = 0; i < eventItems.length; i++) {
    const ev = eventItems[i];
    if (!isPlainObject(ev)) { errors.push(`events[${i}]: must be an object`); continue; }
    if (typeof ev.id !== 'string' || !ev.id) { errors.push(`events[${i}]: missing string id`); continue; }
    if (!expectedEventSet.has(ev.id)) { errors.push(`events[${i}]: unknown event id ${ev.id}`); continue; }
    if (seenEventIds.has(ev.id)) { errors.push(`duplicate event id ${ev.id}`); continue; }
    if (!Array.isArray(ev.pointIds) || ev.pointIds.length === 0 || !ev.pointIds.every((pid: unknown) => typeof pid === 'string' && pid)) {
      errors.push(`event ${ev.id}: pointIds must be a non-empty array of strings`);
      continue;
    }
    const pointIds = ev.pointIds as string[];
    const localSeen = new Set<string>();
    for (const pid of pointIds) {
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
    normalizedEvents.push({ id: ev.id, pointIds: [...pointIds] });
  }

  for (const eid of ctx.eventIds) {
    if (!seenEventIds.has(eid)) errors.push(`missing event id ${eid}`);
  }
  for (const pid of pointsById.keys()) {
    if (!referencedPointIds.has(pid)) errors.push(`orphan point id ${pid}`);
  }

  const normalizedRequests: SortRequest[] = [];
  if (!ctx.allowFollowup && requestItems.length > 0) {
    errors.push('requests must be empty when follow-up is not allowed');
  } else {
    for (let i = 0; i < requestItems.length; i++) {
      const req = requestItems[i];
      if (!isPlainObject(req)) { errors.push(`requests[${i}]: must be an object`); continue; }
      const { pointId, evidenceId, question } = req;
      if (typeof pointId !== 'string' || !pointsById.has(pointId)) {
        errors.push(`requests[${i}]: unknown pointId ${String(pointId)}`);
        continue;
      }
      if (pointsById.get(pointId)?.kind !== 'unclear') {
        errors.push(`requests[${i}]: pointId ${pointId} must be a provisional unclear point`);
      }
      if (typeof evidenceId !== 'string' || !catalogIds.has(evidenceId)) {
        errors.push(`requests[${i}]: unknown catalog evidenceId ${String(evidenceId)}`);
      }
      if (typeof question !== 'string' || !question.trim()) {
        errors.push(`requests[${i}]: question must be a non-empty string`);
      }
      normalizedRequests.push({ pointId, evidenceId: String(evidenceId), question: String(question).trim() });
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, events: normalizedEvents, points: [...pointsById.values()], requests: normalizedRequests };
}

function readBotFiles(group: GroupConfig): Array<{ path: string; file: string; text: string }> {
  const out: Array<{ path: string; file: string; text: string }> = [];
  for (const bot of group.bots) {
    for (const file of ['SOUL.md', 'MEMORY.md']) {
      const path = join(resolve(bot), file);
      try { out.push({ path, file, text: readFileSync(path, 'utf8') }); }
      catch (e) {
        if (absentCode((e as NodeJS.ErrnoException)?.code)) continue;
        console.error(`bank: group learn: ${path}: ${(e as Error).message}`);
      }
    }
  }
  return out;
}

const ruleIdOf = (prefix: string, index: number) => `${prefix}#L${index + 1}`;

const RULE_MARKER_RE = /^\[(?:me|guide|howto:[a-z0-9-]+\.md)#L\d+\]\s*/;

export const stripRuleMarker = (s: unknown) => String(s ?? '').replace(RULE_MARKER_RE, '');

function withRuleIds(prefix: string, content: string): string {
  return String(content ?? '').split('\n')
    .map((line, i) => (line.trim().startsWith('- ') ? `[${ruleIdOf(prefix, i)}] ${line}` : line))
    .join('\n');
}

function evidenceTextWithRuleIds(cat: { id: string; text: string }, files: Map<string, LearnFile>): string {
  const rulePrefix = cat.id === 'cat:me' || cat.id === 'cat:guide' || cat.id.startsWith('cat:howto:') ? cat.id.slice('cat:'.length) : '';
  const marked = rulePrefix && (rulePrefix === 'me' || rulePrefix === 'guide' || files.has(rulePrefix))
    ? withRuleIds(rulePrefix, cat.text)
    : String(cat.text ?? '');
  return marked.trim() || '(empty)';
}

function buildRuleIds(files: Map<string, LearnFile>, meText: string): { ruleIds: Set<string>; rulesList: Array<{ id: string; target: string; text: string }> } {
  const ruleIds = new Set<string>();
  const rulesList: Array<{ id: string; target: string; text: string }> = [];
  const addLines = (prefix: string, content: string) => {
    const lines = String(content ?? '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith('- ')) continue;
      const id = ruleIdOf(prefix, i);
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

const FRAMEWORK_PROMPT_DIRS = ['prompts/protocol', 'prompts/bots', 'prompts/agents', 'docs/policies'];
const FRAMEWORK_PROMPT_FILES = ['prompts/group-protocol.md', 'prompts/global/CLAUDE.md'];

function collectFrameworkDir(dir: string, rel: string, out: Array<{ rel: string; text: string }>) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (e) {
    if (!absentCode((e as NodeJS.ErrnoException)?.code)) console.error(`bank: group learn: ${dir}: ${(e as Error).message}`);
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = `${rel}/${entry.name}`;
    const childPath = join(dir, entry.name);
    if (entry.isDirectory()) { collectFrameworkDir(childPath, childRel, out); continue; }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try { out.push({ rel: childRel, text: readFileSync(childPath, 'utf8') }); }
    catch (e) {
      if (!absentCode((e as NodeJS.ErrnoException)?.code)) console.error(`bank: group learn: ${childPath}: ${(e as Error).message}`);
    }
  }
}

function readFrameworkFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  for (const rel of FRAMEWORK_PROMPT_DIRS) collectFrameworkDir(join(ROOT, rel), rel, out);
  for (const rel of FRAMEWORK_PROMPT_FILES) {
    try { out.push({ rel, text: readFileSync(join(ROOT, rel), 'utf8') }); }
    catch (e) {
      if (!absentCode((e as NodeJS.ErrnoException)?.code)) console.error(`bank: group learn: ${join(ROOT, rel)}: ${(e as Error).message}`);
    }
  }
  return out;
}

const ALLOWED_REPO_DOCS = ['AGENTS.md', 'CLAUDE.md'];

function readRepoDocFiles(group: GroupConfig): Array<{ repo: string; path: string; file: string; text: string }> {
  const out: Array<{ repo: string; path: string; file: string; text: string }> = [];
  const seenRepos = new Set<string>();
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
        console.error(`bank: group learn: ${candidate}: ${(e as Error).message}`);
        continue;
      }
      const trimmed = text.trim();
      if (!trimmed) continue;
      out.push({ repo: basename(repoReal) || 'repo', path: candidate, file, text: trimmed });
    }
  }
  return out;
}

function buildEvidenceCatalog({ meText, files, botFiles, repoDocs = [], frameworkFiles = [] }: {
  meText: string;
  files: Map<string, LearnFile>;
  botFiles: Array<{ path: string; file: string; text: string }>;
  repoDocs?: Array<{ repo: string; path: string; file: string; text: string }>;
  frameworkFiles?: Array<{ rel: string; text: string }>;
}): Map<string, EvidenceEntry> {
  const catalog = new Map<string, EvidenceEntry>();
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
  for (const fw of frameworkFiles) {
    const id = `cat:framework:${fw.rel}`;
    catalog.set(id, { id, label: fw.rel, text: fw.text });
  }
  return catalog;
}

function buildSortEventRecord(m: LearnMessage, flag: ScanFlag, repoLabel: (cwd?: string | null) => string): SortEventInput {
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
    pages: flag.pages ?? [],
    repos: flag.repos ?? [],
  };
}

function buildInboxEventRecord(it: LearnInboxItem, name: string, pick?: ScanPick): SortEventInput {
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
    pages: pick?.pages ?? [],
    repos: pick?.repos ?? [],
  };
}

function buildSortInput({ fixedSections, eventsChunk, catalogEntries, extraEvidence = [], followupNote = '' }: {
  fixedSections: string[];
  eventsChunk: SortEventInput[];
  catalogEntries: Array<{ id: string; label: string }>;
  extraEvidence?: EvidenceEntry[];
  followupNote?: string;
}): string {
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

function mergeProposalPointsAcrossChunks(points: SortPoint[], eventLinksByPoint: Map<string, Set<string>>): SortPoint[] {
  const out: SortPoint[] = [];
  const proposalByKey = new Map<string, SortPoint>();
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
      normKey(p.section ?? ''),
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
    existing.evidenceIds = [...new Set([...(existing.evidenceIds ?? []), ...(p.evidenceIds ?? [])])];
    existing.notChecked = [...new Set([...(existing.notChecked ?? []), ...(p.notChecked ?? [])])];
    existing.eventIds = [...new Set([...(existing.eventIds ?? []), ...(eventLinksByPoint.get(p.id) ?? [])])];
    if ((existing.notChecked ?? []).length > 0 || p.recommendation === 'reject') {
      existing.recommendation = 'reject';
    }
  }
  return out;
}

const RULE_ID_PREFIX_RE = /^(.+)#L\d+$/;

function historyTimeMs(value: unknown): number {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : -Infinity;
}

function buildHistory({ name, priorDecisions, cases, max }: {
  name: string;
  priorDecisions: PriorDecision[];
  cases: Array<Record<string, unknown>>;
  max: number;
}): { section: string; decisionIds: Set<string> } {
  const groupPrefix = `groups/${name}/`;
  const entries: Array<{ ms: number; line: string; decisionId?: string; ruleKey?: string }> = [];
  for (const d of priorDecisions) {
    if (!d || typeof d.day !== 'string' || typeof d.number !== 'number' || !Number.isInteger(d.number)) continue;
    const targets: unknown[] = Array.isArray(d.targets) ? d.targets : [];
    const relevant = targets.some((t: unknown) => {
      const target = isPlainObject(t) ? t : {};
      return target.group === name || target.target === 'me.md' || String(target.target ?? '').startsWith(groupPrefix);
    });
    if (!relevant) continue;
    const decision = isPlainObject(d.decision) ? d.decision : {};
    const status = String(decision.status ?? 'waiting');
    if (status !== 'rejected' && status !== 'waiting') continue;
    const id = `dec:${d.day}#${d.number}`;
    const first = isPlainObject(targets[0]) ? targets[0] : {};
    const at = typeof decision.at === 'string' ? decision.at : '';
    const atSuffix = at ? ` at=${at}` : '';
    entries.push({
      ms: historyTimeMs(at || d.day),
      line: `- ${id} [${status}${atSuffix}] ${String(d.op)} ${String(first.target ?? '')}: ${oneLine(first.text || first.before)}`,
      decisionId: id,
    });
  }
  for (const c of cases) {
    const row = parseCaseRow(c);
    if (!row) continue;
    const key = row.rule.trim();
    if (!key) continue;
    entries.push({ ms: historyTimeMs(row.date), line: `- ${key} (rejected at ${row.date})`, ruleKey: key });
  }
  entries.sort((a, b) => b.ms - a.ms || b.line.localeCompare(a.line));
  const limit = Math.max(0, max);
  const seenRules = new Set<string>();
  const top: typeof entries = [];
  for (const e of entries) {
    if (top.length >= limit) break;
    if (e.ruleKey) {
      if (seenRules.has(e.ruleKey)) continue;
      seenRules.add(e.ruleKey);
    }
    top.push(e);
  }
  const decisionIds = new Set<string>();
  for (const e of top) if (e.decisionId) decisionIds.add(e.decisionId);
  return { section: `# history\n${top.length ? top.map(e => e.line).join('\n') : '(none)'}`, decisionIds };
}

export async function sortDirectives({
  name,
  bank,
  group,
  messages,
  flags,
  inboxItems,
  inboxPicks = new Map(),
  files,
  cases,
  ask,
  otherGroups = [],
  priorDecisions = [],
  sortProse,
  sortSpec = parseModelSpec(cfg('group_memory.learn_sort_model'), 'group_memory.learn_sort_model'),
}: {
  name: string;
  bank: string;
  group: GroupConfig;
  messages: LearnMessage[];
  flags: ScanFlag[];
  inboxItems: LearnInboxItem[];
  inboxPicks?: Map<string, ScanPick>;
  files: Map<string, LearnFile>;
  cases: Array<Record<string, unknown>>;
  ask: AskFn;
  otherGroups?: string[];
  priorDecisions?: PriorDecision[];
  sortProse: string;
  sortSpec?: ModelSpec;
}): Promise<SortResult> {
  const byN = new Map<number, LearnMessage>(messages.map(m => [m.n, m]));
  const repoLabel = makeRepoLabel(group);
  const mp = mePath(bank);
  const meRaw = existsSync(mp) ? readFileSync(mp, 'utf8') : '';
  const meText = meRaw.trim();
  const botFiles = readBotFiles(group);
  const repoDocs = readRepoDocFiles(group);
  const frameworkFiles = readFrameworkFiles();
  const catalog = buildEvidenceCatalog({ meText, files, botFiles, repoDocs, frameworkFiles });
  const catalogEntries = [...catalog.values()].map(({ id, label }) => ({ id, label }));
  const catalogIds = new Set(catalog.keys());
  const { ruleIds, rulesList } = buildRuleIds(files, meRaw);
  const targetIds = new Set(['me', ...files.keys()]);

  const history = buildHistory({ name, priorDecisions, cases, max: cfg('group_memory.learn_history_max') });
  const decisionIds = history.decisionIds;
  const topicTargets = [...files.keys()].filter(k => k.startsWith('howto:')).sort();

  const baseSections: string[] = [
    `# me.md\n${withRuleIds('me', meRaw).trim() || '(empty)'}`,
    `# guide.md\n${withRuleIds('guide', files.get('guide')?.text ?? '').trim() || '(empty)'}`,
    `# topics\n${topicTargets.length ? topicTargets.map(t => `- ${t}`).join('\n') : '(none)'}`,
    history.section,
  ];
  for (const b of botFiles) {
    baseSections.push(`# bot file ${b.path} (read only)\n${b.text.trim() || '(empty)'}`);
  }

  const chunkSections = (chunk: SortEventInput[]): { sections: string[]; sentPages: Set<string> } => {
    const pages = new Set<string>();
    const repos = new Set<string>();
    for (const ev of chunk) {
      for (const p of ev.pages ?? []) {
        const target = `howto:${p}`;
        if (files.has(target)) pages.add(target);
      }
      for (const r of ev.repos ?? []) repos.add(r);
    }
    const sections = [...baseSections];
    if (pages.size) {
      const blocks = [...pages].sort().map(t => {
        const e = files.get(t)!;
        return `# ${e.label}\n${withRuleIds(e.target, e.text).trim() || '(empty)'}`;
      });
      sections.push(`# topic pages\n${blocks.join('\n\n')}`);
    }
    const maxEvidenceBytes = cfg('group_memory.learn_evidence_max_bytes');
    let includedRepoBytes = 0;
    const seenDocHashes = new Set<string>();
    for (const rd of repoDocs) {
      if (!repos.has(rd.repo)) continue;
      const hash = createHash('sha256').update(rd.text).digest('hex');
      if (seenDocHashes.has(hash)) continue;
      const section = `# repo doc ${rd.repo}/${rd.file} (read only)\n${rd.text}`;
      const bytes = Buffer.byteLength(section, 'utf8');
      if (includedRepoBytes + bytes > maxEvidenceBytes) continue;
      seenDocHashes.add(hash);
      sections.push(section);
      includedRepoBytes += bytes;
    }
    return { sections, sentPages: pages };
  };

  const unsentPageTarget = (p: SortPoint, sentPages: Set<string>): string => {
    let target = '';
    if (p.kind === 'proposal') {
      if (typeof p.target === 'string' && p.target.startsWith('howto:') && files.has(p.target)) target = p.target;
    } else if (p.kind === 'repeat') {
      const m = RULE_ID_PREFIX_RE.exec(typeof p.existingRuleId === 'string' ? p.existingRuleId.trim() : '');
      if (m && m[1].startsWith('howto:') && files.has(m[1])) target = m[1];
    }
    return target && !sentPages.has(target) ? target : '';
  };

  const allEvents: SortEventInput[] = [
    ...flags.map(f => buildSortEventRecord(byN.get(f.n) ?? { n: f.n, msg: f.words, cli: 'claude', cwd: '', before: '' }, f, repoLabel)),
    ...inboxItems.map(it => buildInboxEventRecord(it, name, inboxPicks.get(it.id))),
  ];

  const max = cfg('group_memory.guide_max_chars');
  const maxRetries = cfg('group_memory.learn_validation_retries');
  const maxFollowupRounds = cfg('group_memory.learn_followup_max_rounds');
  const system = sortSystem(sortProse, name, max, otherGroups);
  const limit = requestByteLimit(sortSpec.cli);

  let cost = 0;
  let tokens: Tokens | null = null;
  let hasCost = false;
  const unprocessed: SortUnprocessed[] = [];
  const allChunkEvents: SortEvent[] = [];
  const allChunkPoints: SortPoint[] = [];
  const eventLinksByPoint = new Map<string, Set<string>>();
  const checkedCorrectionIds = new Set<string>();

  const recordUsage = (res: AskResult) => {
    const callCost = Number(res?.cost) || 0;
    cost += callCost;
    if (res?.tokens) tokens = addTokens(tokens, res.tokens);
    if (!res?.tokens || callCost > 0) hasCost = true;
  };

  const makeChunkInput = (chunk: SortEventInput[]) => buildSortInput({
    fixedSections: chunkSections(chunk).sections,
    eventsChunk: chunk,
    catalogEntries,
  });
  const { chunks, oversized } = splitRequestChunks(allEvents, makeChunkInput, cfg('group_memory.learn_sort_max_items'), sortSpec.cli, system);
  for (const o of oversized) {
    const reason = `oversized sort request (${o.bytes} bytes > limit ${o.limit})`;
    console.error(`bank: group learn: ${reason} for event ${o.item.id}`);
    unprocessed.push({ id: o.item.id, code: 'oversized_singleton', words: o.item.ownerMessage, reason });
  }

  type ValidatedCall = { ok: true; parsed: Extract<SortParseResult, { ok: true }> } | { ok: false; errors: string[] };

  const runValidatedCall = async (baseInput: string, parseCtx: SortCtx): Promise<ValidatedCall> => {
    let lastErrors: string[] = [];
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
      if ('errors' in parsed) {
        lastErrors = parsed.errors;
        continue;
      }
      return { ok: true, parsed };
    }
    return { ok: false, errors: lastErrors };
  };

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const { sections, sentPages } = chunkSections(chunk);
    const eventIds = chunk.map(ev => ev.id);
    const inboxEventIds = new Set<string>(chunk.filter(ev => ev.isInbox).map(ev => ev.id));
    const nonEventEvidenceIds = new Set<string>([...catalogIds, ...decisionIds]);
    const eventRefByEventId = new Map<string, string>(chunk.map(ev => [ev.id, ev.evidenceRef]));
    const evidenceIds = new Set<string>(nonEventEvidenceIds);
    for (const ev of chunk) evidenceIds.add(ev.evidenceRef);

    const baseInput = buildSortInput({ fixedSections: sections, eventsChunk: chunk, catalogEntries });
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

    if ('errors' in first) {
      const reason = `sort validation failed: ${first.errors.join('; ')}`;
      console.error(`bank: group learn: ${reason}`);
      for (const ev of chunk) {
        unprocessed.push({ id: ev.id, code: 'validation_failed', words: ev.ownerMessage, reason });
      }
      continue;
    }

    const notCheckedByPoint: Map<string, string[]> = new Map();
    const addNotChecked = (pid: string, note: string) => {
      const list = notCheckedByPoint.get(pid) ?? [];
      if (!list.includes(note)) list.push(note);
      notCheckedByPoint.set(pid, list);
    };
    const eventsById = new Map<string, SortEvent>(first.parsed.events.map(e => [e.id, { id: e.id, pointIds: [...e.pointIds] }]));
    const pointsById = new Map<string, SortPoint>(first.parsed.points.map(p => [p.id, { ...p }]));

    const pageNeededBy = new Map<string, string>();
    for (const p of first.parsed.points) {
      const target = unsentPageTarget(p, sentPages);
      if (target) pageNeededBy.set(p.id, `cat:${target}`);
    }

    const requests = first.parsed.requests;
    const checkedPages = new Set(sentPages);
    if (maxFollowupRounds <= 0) {
      for (const [pid, catId] of pageNeededBy) addNotChecked(pid, `${catId} (page not sent and follow-up is not available)`);
    } else if (requests.length > 0 || pageNeededBy.size > 0) {
      const selectedEvidence: EvidenceEntry[] = [];
      let usedEvidenceBytes = 0;
      const maxEvidenceBytes = cfg('group_memory.learn_evidence_max_bytes');

      const requestedUniqueIds = [...new Set(requests.map(r => r.evidenceId))];
      const evidenceIdOrder = [...new Set([...requestedUniqueIds, ...pageNeededBy.values()])];
      const unresolvedPointIds = new Set<string>([...requests.map(r => r.pointId), ...pageNeededBy.keys()]);
      const linkedChunkEvents = chunk.filter(ev => {
        const mapped = eventsById.get(ev.id);
        return mapped && mapped.pointIds.some(pid => unresolvedPointIds.has(pid));
      });

      const makeFollowupEvents = () => linkedChunkEvents.map(ev => {
        const mapped = eventsById.get(ev.id);
        const onlyUnresolved = mapped ? mapped.pointIds.filter((pid: string) => unresolvedPointIds.has(pid)) : [];
        return { ...ev, unresolvedPointIds: onlyUnresolved };
      });
      const followupEventsMeta = makeFollowupEvents();
      const unresolvedPoints = [...unresolvedPointIds].map(pid => pointsById.get(pid)).filter((pt): pt is SortPoint => Boolean(pt));
      const followupNote = [
        SORT_FOLLOWUP_PROMPT,
        `Unresolved points per event: ${JSON.stringify(followupEventsMeta.map(e => ({ id: e.id, pointIds: e.unresolvedPointIds })))}`,
        `Unresolved points: ${JSON.stringify(unresolvedPoints)}`,
      ].join('\n');

      for (const evId of evidenceIdOrder) {
        const affected = new Set<string>([
          ...requests.filter(r => r.evidenceId === evId).map(r => r.pointId),
          ...[...pageNeededBy.entries()].filter(([, catId]) => catId === evId).map(([pid]) => pid),
        ]);
        const cat = catalog.get(evId);
        if (!cat) {
          for (const pid of affected) addNotChecked(pid, `${evId} (not in evidence catalog)`);
          continue;
        }
        const entryText = evidenceTextWithRuleIds(cat, files);
        const entryBytes = Buffer.byteLength(`## ${cat.id} (${cat.label})\n${entryText}`, 'utf8');
        const nextList: EvidenceEntry[] = [...selectedEvidence, { id: cat.id, label: cat.label, text: entryText }];
        const probeInput = buildSortInput({
          fixedSections: sections,
          eventsChunk: followupEventsMeta,
          catalogEntries: [],
          extraEvidence: nextList,
          followupNote,
        });
        if (usedEvidenceBytes + entryBytes > maxEvidenceBytes || measureRequestBytes(sortSpec.cli, system, probeInput) > limit) {
          for (const pid of affected) addNotChecked(pid, `${evId} (exceeds evidence or request byte limit)`);
          continue;
        }
        selectedEvidence.push({ id: cat.id, label: cat.label, text: entryText });
        if (cat.id.startsWith('cat:howto:')) checkedPages.add(cat.id.slice('cat:'.length));
        usedEvidenceBytes += entryBytes;
      }

      if (selectedEvidence.length > 0) {
        const followupEventIds = linkedChunkEvents.map(ev => ev.id);
        const followupInput = buildSortInput({
          fixedSections: sections,
          eventsChunk: followupEventsMeta,
          catalogEntries: [],
          extraEvidence: selectedEvidence,
          followupNote,
        });
        const followup: ValidatedCall = await runValidatedCall(followupInput, {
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
        if ('errors' in followup) {
          for (const pid of unresolvedPointIds) addNotChecked(pid, `follow-up validation failed: ${followup.errors.join('; ')}`);
        } else {
          for (const fp of followup.parsed.points) {
            pointsById.set(fp.id, { ...fp });
          }
        }
      }
    }

    for (const [pid, current] of pointsById) {
      const stillTarget = unsentPageTarget(current, checkedPages);
      if (stillTarget) addNotChecked(pid, `cat:${stillTarget}`);
    }

    const prefix = chunks.length > 1 ? `c${cIdx}:` : '';
    const remapId = (pid: string) => `${prefix}${pid}`;
    for (const [origPid, pt] of pointsById.entries()) {
      const globalPid = remapId(origPid);
      const notChecked = [...new Set([...(pt.notChecked ?? []), ...(notCheckedByPoint.get(origPid) ?? [])])];
      const nextPt: SortPoint = { ...pt, id: globalPid, ...(notChecked.length ? { notChecked } : {}) };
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
        if (!set) { set = new Set<string>(); eventLinksByPoint.set(pid, set); }
        set.add(ev.id);
      }
    }
  }

  const eventById = new Map<string, SortEventInput>(allEvents.map(ev => [ev.id, ev]));
  const ruleById = new Map(rulesList.map(r => [r.id, r]));
  const isRuleAcceptedBefore = (rule: { id: string; target: string; text: string }, eventAt: string, sourceId: string): boolean => {
    const entry = rule.target === 'me' ? undefined : files.get(rule.target);
    const targetPath = rule.target === 'me' ? 'me.md' : (entry ? `groups/${name}/${entry.label}` : '');
    if (!targetPath) return false;
    const history = resolveDecisionHistory(priorDecisions as Array<Record<string, any>>, { target: targetPath, text: rule.text, incidentAt: eventAt });
    return classifyCorrectionIncident({
      lessonKey: `${targetPath}\0${rule.text.toLowerCase()}`,
      group: name,
      target: targetPath,
      sourceId,
      eventAt,
      kind: 'correction',
      history,
    }).eligible;
  };
  const anyAcceptedByTime = new Map<string, boolean>();
  const hasAcceptedRuleBefore = (eventAt: string, sourceId: string): boolean => {
    const cached = anyAcceptedByTime.get(eventAt);
    if (cached !== undefined) return cached;
    const ok = rulesList.some(r => isRuleAcceptedBefore(r, eventAt, sourceId));
    anyAcceptedByTime.set(eventAt, ok);
    return ok;
  };

  for (const p of allChunkPoints) {
    if (p.kind === 'other_group' || p.signal !== 'correction') continue;
    if (Array.isArray(p.notChecked) && p.notChecked.length > 0) continue;
    const eids = eventLinksByPoint.get(p.id);
    if (!eids) continue;
    for (const eid of eids) {
      const ev = eventById.get(eid);
      if (!ev?.at) continue;
      const sourceId = ev.sourceId || eid;
      if (p.kind === 'repeat') {
        const ruleId = typeof p.existingRuleId === 'string' ? p.existingRuleId.trim() : '';
        const rule = ruleById.get(ruleId);
        if (!rule || !isRuleAcceptedBefore(rule, ev.at, sourceId)) continue;
      } else if (!hasAcceptedRuleBefore(ev.at, sourceId)) {
        continue;
      }
      checkedCorrectionIds.add(eid);
    }
  }

  const mergedPoints = mergeProposalPointsAcrossChunks(allChunkPoints, eventLinksByPoint);
  return { events: allChunkEvents, points: mergedPoints, unprocessed, cost, tokens, hasCost, checkedCorrectionIds: [...checkedCorrectionIds] };
}
