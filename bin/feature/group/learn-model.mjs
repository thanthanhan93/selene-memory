import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { realOrSelf, underDir } from '../../infra/fs.mjs';
import { repoRoot } from '../../infra/git.mjs';
import { mePath } from '../../entity/group-memory.mjs';

export const DEFAULT_PROMPTS_DIR = join(ROOT, 'prompts', 'learn');
export const AGY_MAX_MESSAGE_BYTES = 191580;

const SCAN_PLACEHOLDERS = new Set();
const SORT_PLACEHOLDERS = new Set(['group', 'guide_max_chars']);
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const SCAN_FORMAT = [
  'For each flagged line output exactly one line: <n> | <owner words> | <narrowest lesson>',
  'Never output the same n more than once; if a message has several points, put them on that one line.',
  'Output only those lines, or NONE.',
].join('\n');

const ALLOWED_CLIS = new Set(['claude', 'agy']);
const SCAN_RETRY_REMINDER = 'Your previous output for this batch was malformed. Output exactly one line per flagged n, never repeating an n; if a message has several points, put them on that one line. Each flagged line must be exactly `<n> | <owner words> | <narrowest lesson>` on one line, or output `NONE` when nothing is flagged.';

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
  const scan = readPromptFile(join(promptsDir, 'scan.md'), SCAN_PLACEHOLDERS);
  const sort = readPromptFile(join(promptsDir, 'sort.md'), SORT_PLACEHOLDERS);
  return { scan, sort };
}

function scanSystem(scanProse) {
  return `${scanProse}\n${SCAN_FORMAT}`;
}

function renderSortProse(sortProse, name, max) {
  const vars = { group: name, guide_max_chars: String(max) };
  return sortProse.replace(PLACEHOLDER_RE, (_, key) => vars[key]);
}

function sortSystem(sortProse, name, max, otherGroups = []) {
  const lines = [renderSortProse(sortProse, name, max)];
  if (otherGroups.length) {
    lines.push(`This group shares a bot with other group(s): ${otherGroups.join(', ')}. If a flagged transcript line (not an inbox line) belongs specifically to one of those other groups, use OTHER_GROUP. If it applies to all of them, apply it normally in this group.`);
  }
  lines.push(
    'Output EXACTLY one directive per input line, in the order of the input lines, using only these forms:',
    'n | ADD | guide | <line>',
    'n | ADD | howto:<kebab-name>.md | <line>',
    'n | EDIT | guide | <old line> => <new line>',
    'n | EDIT | howto:<file>.md | <old line> => <new line>',
    'n | DELETE | guide | <line>',
    'n | DELETE | howto:<file>.md | <line>',
    'n | REPEAT | <existing line or lesson>',
    'n | ME | <line to propose for me.md>',
    'n | FACT | <fact the owner stated>',
    'n | UNSURE | <text the words do not settle>',
    ...(otherGroups.length ? ['n | OTHER_GROUP | <group-name> | <reason>'] : []),
    'n | DROP',
  );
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
  const bytes = Buffer.byteLength(content, 'utf8');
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
    const payload = JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n';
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

function parseScanBatch(text, known) {
  const lines = String(text ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return { validCount: 0, allNone: false, flags: [], resolvedNs: new Set(), invalidNs: new Set(), reason: 'scan returned no output' };
  if (lines.length === 1 && /^NONE$/i.test(lines[0])) {
    return { validCount: 0, allNone: true, flags: [], resolvedNs: new Set(), invalidNs: new Set(), reason: '' };
  }
  const flagsByN = new Map();
  const resolvedNs = new Set();
  const invalidNs = new Set();
  let validCount = 0;
  let lastReason = '';
  for (const line of lines) {
    const m = /^(\d+)\s*\|\s*(.*?)\s*\|\s*(.*)$/.exec(line);
    if (m) {
      const n = Number(m[1]);
      const words = m[2].trim();
      const lesson = m[3].trim();
      if (!known.has(n)) {
        console.error(`bank: group learn: scan output names unknown line ${n}`);
        lastReason = `scan output names unknown line ${n}`;
        continue;
      }
      if (!lesson) {
        invalidNs.add(n);
        lastReason = `scan output has empty lesson for line ${n}`;
        continue;
      }
      validCount++;
      resolvedNs.add(n);
      if (/^NONE$/i.test(lesson)) continue;
      const existing = flagsByN.get(n);
      if (existing) {
        existing.lesson = `${existing.lesson}; ${lesson}`;
        if (!existing.words && words) existing.words = words;
      } else {
        flagsByN.set(n, { n, words, lesson });
      }
      continue;
    }
    const lead = /^(\d+)\s*\|/.exec(line);
    if (lead) {
      const n = Number(lead[1]);
      if (!known.has(n)) {
        console.error(`bank: group learn: scan output names unknown line ${n}`);
        lastReason = `scan output names unknown line ${n}`;
      } else {
        invalidNs.add(n);
        lastReason = `invalid scan output for line ${n}`;
      }
      continue;
    }
    lastReason = `invalid scan output: ${clipText(line, 160)}`;
  }
  for (const n of resolvedNs) invalidNs.delete(n);
  return { validCount, allNone: false, flags: [...flagsByN.values()], resolvedNs, invalidNs, reason: lastReason || 'invalid scan output' };
}

export async function scanMessages({ messages, group, ask, scanProse, scanSpec = parseModelSpec(cfg('group_memory.learn_scan_model'), 'group_memory.learn_scan_model') }) {
  const repoLabel = makeRepoLabel(group);
  const batchSize = cfg('group_memory.learn_scan_batch_size');
  const attempts = cfg('group_memory.learn_scan_attempts');
  const flags = [];
  const unprocessed = [];
  const seen = new Set();
  const system = scanSystem(scanProse);
  let cost = 0;
  let tokens = null;
  let hasCost = false;
  for (let i = 0; i < messages.length; i += batchSize) {
    let pending = messages.slice(i, i + batchSize);
    const batchFlags = new Map();
    let lastReason = 'invalid scan output';
    for (let attempt = 0; attempt < attempts && pending.length; attempt++) {
      const baseInput = pending.map(m => JSON.stringify({ n: m.n, repo: repoLabel(m.cwd), before: oneLine(m.before), msg: oneLine(m.msg) })).join('\n');
      const input = attempt > 0 ? `${baseInput}\n\n${SCAN_RETRY_REMINDER}` : baseInput;
      const known = new Set(pending.map(m => m.n));
      const res = await ask({ cli: scanSpec.cli, model: scanSpec.model, system, input });
      const callCost = Number(res?.cost) || 0;
      cost += callCost;
      if (res?.tokens) tokens = addTokens(tokens, res.tokens);
      if (!res?.tokens || callCost > 0) hasCost = true;
      const parsed = parseScanBatch(res?.text, known);
      if (parsed.allNone) {
        pending = [];
        break;
      }
      if (parsed.validCount === 0) {
        lastReason = parsed.reason;
        continue;
      }
      for (const f of parsed.flags) {
        const existing = batchFlags.get(f.n);
        if (existing) {
          existing.lesson = `${existing.lesson}; ${f.lesson}`;
          if (!existing.words && f.words) existing.words = f.words;
        } else {
          batchFlags.set(f.n, f);
        }
      }
      lastReason = parsed.reason;
      pending = pending.filter(m => parsed.invalidNs.has(m.n));
    }
    for (const f of batchFlags.values()) {
      if (seen.has(f.n)) continue;
      seen.add(f.n);
      flags.push(f);
    }
    for (const m of pending) {
      unprocessed.push({ n: m.n, words: m.msg, reason: lastReason });
    }
  }
  return { flags, unprocessed, cost, tokens, hasCost };
}

function parseDirectives(text, messages, inboxItems) {
  const byN = new Map(messages.map(m => [m.n, m]));
  const byI = new Map(inboxItems.map(it => [it.id, it]));
  const resolveId = id => {
    if (/^i\d+$/.test(id)) {
      const it = byI.get(id);
      return it ? { words: it.text, reply: '' } : null;
    }
    const m = byN.get(Number(id));
    return m ? { words: m.msg, reply: m.before } : null;
  };
  const out = [];
  const malformedLine = (id, reason) => {
    console.error(`bank: group learn: ${reason}`);
    out.push({ id, kind: null, malformed: reason, words: resolveId(id)?.words ?? '', reply: resolveId(id)?.reply ?? '' });
  };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([^\s|]+)\s*\|\s*(ADD|EDIT|DELETE|REPEAT|ME|FACT|UNSURE|DROP|OTHER_GROUP)\b\s*(?:\|\s*([\s\S]*))?$/.exec(line);
    if (!m) {
      console.error(`bank: group learn: unknown directive: ${clipText(line)}`);
      const lead = /^([^\s|]+)\s*\|/.exec(line);
      if (lead && resolveId(lead[1]) !== null) malformedLine(lead[1], `malformed directive for ${lead[1]}`);
      continue;
    }
    const id = m[1], kind = m[2], rest = (m[3] ?? '').trim();
    const found = resolveId(id);
    if (found === null) { console.error(`bank: group learn: directive for unknown line ${id}`); continue; }
    const { words, reply } = found;
    if (kind === 'DROP') { out.push({ id, kind, words, reply, target: '', text: '' }); continue; }
    if (kind === 'OTHER_GROUP') {
      const cut = rest.indexOf('|');
      const target = (cut < 0 ? rest : rest.slice(0, cut)).trim();
      const text = (cut < 0 ? '' : rest.slice(cut + 1)).trim();
      if (!target) { malformedLine(id, `malformed OTHER_GROUP directive for ${id}`); continue; }
      out.push({ id, kind, words, reply, target, text });
      continue;
    }
    if (kind === 'ADD' || kind === 'DELETE') {
      const cut = rest.indexOf('|');
      if (cut < 0) { malformedLine(id, `malformed ${kind} directive for ${id}`); continue; }
      const target = rest.slice(0, cut).trim();
      const text = rest.slice(cut + 1).trim();
      if (!target || !text) { malformedLine(id, `malformed ${kind} directive for ${id}`); continue; }
      out.push({ id, kind, words, reply, target, text });
      continue;
    }
    if (kind === 'EDIT') {
      const cut = rest.indexOf('|');
      if (cut < 0) { malformedLine(id, `malformed EDIT directive for ${id}`); continue; }
      const target = rest.slice(0, cut).trim();
      const body = rest.slice(cut + 1).trim();
      const sep = body.indexOf(' => ');
      if (sep < 0) { malformedLine(id, `malformed EDIT directive for ${id}`); continue; }
      const oldText = body.slice(0, sep).trim();
      const text = body.slice(sep + 4).trim();
      if (!target || !oldText || !text) { malformedLine(id, `malformed EDIT directive for ${id}`); continue; }
      out.push({ id, kind, words, reply, target, oldText, text });
      continue;
    }
    if (!rest) { malformedLine(id, `empty ${kind} directive for ${id}`); continue; }
    out.push({ id, kind, words, reply, target: '', text: rest });
  }
  return out;
}

function readBotFiles(group) {
  const out = [];
  for (const bot of group.bots) {
    for (const file of ['SOUL.md', 'MEMORY.md']) {
      const path = join(resolve(bot), file);
      try { out.push({ path, text: readFileSync(path, 'utf8') }); }
      catch (e) {
        if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) continue;
        console.error(`bank: group learn: ${path}: ${/** @type {Error} */ (e).message}`);
      }
    }
  }
  return out;
}

export async function sortDirectives({ name, bank, group, messages, flags, inboxItems, files, cases, ask, otherGroups = [], sortProse, sortSpec = parseModelSpec(cfg('group_memory.learn_sort_model'), 'group_memory.learn_sort_model') }) {
  const byN = new Map(messages.map(m => [m.n, m]));
  const repoLabel = makeRepoLabel(group);
  const howtoBlocks = [...files.values()].filter(e => e.target !== 'guide').map(e => `# ${e.label}\n${e.text.trim() || '(empty)'}`);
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
  const flaggedBlocks = flags.map(f => {
    const msg = byN.get(f.n) || {};
    const reply = JSON.stringify(oneLine(msg.before)).replaceAll('|', '\\u007c');
    return `${f.n} | ${oneLine(f.words)} | ${oneLine(f.lesson)} | ${repoLabel(msg.cwd)} | ${msg.d || ''} | ${reply}`;
  });
  const inboxBlocks = inboxItems.map(it => `${it.id} | ${oneLine(it.text)} | ${oneLine(it.text)} | ${name} | ${it.at}`);
  const mp = mePath(bank);
  const meText = existsSync(mp) ? readFileSync(mp, 'utf8').trim() : '';
  const botSections = readBotFiles(group).map(b => `# bot file ${b.path} (read only)\n${b.text.trim() || '(empty)'}`);
  const fixedSections = [
    `# me.md\n${meText || '(empty)'}`,
    `# guide.md\n${files.get('guide').text.trim() || '(empty)'}`,
  ];
  if (howtoBlocks.length) fixedSections.push(`# howto files\n${howtoBlocks.join('\n\n')}`);
  fixedSections.push(`# dropped lines (never propose again)\n${droppedLines.length ? droppedLines.map(l => `- ${l}`).join('\n') : '(none)'}`);
  fixedSections.push(...botSections);
  const buildSortInput = (flaggedChunk, inboxChunk) => [
    ...fixedSections,
    `# flagged lines (n | owner words | lesson | repo | date | agent reply before, as a JSON string)\n${flaggedChunk.length ? flaggedChunk.join('\n') : '(none)'}`,
    `# inbox lines (id | text | text | group | at)\n${inboxChunk.length ? inboxChunk.join('\n') : '(none)'}`,
  ].join('\n\n');
  const max = cfg('group_memory.guide_max_chars');
  const system = sortSystem(sortProse, name, max, otherGroups);
  const messageBytes = input => Buffer.byteLength(`${system}\n\n${input}`, 'utf8');
  const fits = input => sortSpec.cli !== 'agy' || messageBytes(input) <= AGY_MAX_MESSAGE_BYTES;
  const chunks = [];
  if (sortSpec.cli !== 'agy' || (!flaggedBlocks.length && !inboxBlocks.length)) {
    chunks.push({ flagged: flaggedBlocks, inbox: inboxBlocks });
  } else {
    let flaggedChunk = [];
    let inboxChunk = [];
    const flush = () => {
      if (!flaggedChunk.length && !inboxChunk.length) return;
      chunks.push({ flagged: flaggedChunk, inbox: inboxChunk });
      flaggedChunk = [];
      inboxChunk = [];
    };
    for (const line of flaggedBlocks) {
      const next = [...flaggedChunk, line];
      if (!fits(buildSortInput(next, inboxChunk))) {
        flush();
        const single = buildSortInput([line], []);
        if (!fits(single)) {
          throw new Error(`agy sort message is ${messageBytes(single)} bytes (limit ${AGY_MAX_MESSAGE_BYTES})`);
        }
        flaggedChunk = [line];
      } else {
        flaggedChunk = next;
      }
    }
    for (const line of inboxBlocks) {
      const next = [...inboxChunk, line];
      if (!fits(buildSortInput(flaggedChunk, next))) {
        flush();
        const single = buildSortInput([], [line]);
        if (!fits(single)) {
          throw new Error(`agy sort message is ${messageBytes(single)} bytes (limit ${AGY_MAX_MESSAGE_BYTES})`);
        }
        inboxChunk = [line];
      } else {
        inboxChunk = next;
      }
    }
    flush();
  }
  const directives = [];
  let cost = 0;
  let tokens = null;
  let hasCost = false;
  for (const chunk of chunks) {
    const input = buildSortInput(chunk.flagged, chunk.inbox);
    const res = await ask({ cli: sortSpec.cli, model: sortSpec.model, system, input });
    const callCost = Number(res?.cost) || 0;
    cost += callCost;
    if (res?.tokens) tokens = addTokens(tokens, res.tokens);
    if (!res?.tokens || callCost > 0) hasCost = true;
    directives.push(...parseDirectives(res?.text, messages, inboxItems));
  }
  return { directives, cost, tokens, hasCost };
}
