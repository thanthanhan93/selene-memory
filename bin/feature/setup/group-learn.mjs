import { mkdtempSync, mkdirSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { BANK } from '../../infra/roots.mjs';
import { cfg } from '../../infra/config.mjs';
import { repoRoot } from '../../infra/git.mjs';
import { today } from '../../infra/time.mjs';
import { cacheRoot, initCacheDir } from '../../entity/cache.mjs';
import { readGroups, readCases, casesPath, recordCase, isDroppedLine, mePath, guidePath, howtoDir, snapshotInboxRaw, clearProcessedInbox, withGroupWriteLock, groupsRoot, groupDir } from '../../entity/group-memory.mjs';
import { readOwnerMessages } from '../../source/owner-messages.mjs';
import { usageError } from '../../infra/help.mjs';

const LEARN_USAGE = 'usage: bank group learn [--group <name>] [--dry] [--since <iso|Nd|Nh>] [--now <iso>]';
const HOWTO_RE = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/;

const realOrSelf = p => {
  if (!p) return p;
  try { return realpathSync(p); } catch {}
  const tail = [];
  let cur = resolve(p);
  while (true) {
    try { return join(realpathSync(cur), ...tail); } catch {}
    const parent = dirname(cur);
    if (parent === cur) return p;
    tail.unshift(basename(cur));
    cur = parent;
  }
};
const underDir = (p, dir) => (realOrSelf(p) + sep).startsWith(realOrSelf(dir) + sep);

const clipText = (s, n = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();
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

export function askClaude({ model, system, input }) {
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

function buildInGroup(group) {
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

const cursorPath = (name, bank) => join(cacheRoot(bank), 'group-learn', `${name}.json`);

const firstRunSinceMs = nowMs => nowMs - cfg('group_memory.first_run_window_ms');

const MAX_SEEN = 5000;
const messageFingerprint = r =>
  createHash('sha256').update(`${r.cli}\0${r.sid}\0${r.ms}\0${r.msg}`).digest('hex').slice(0, 16);

function mergeSeen(existing, added) {
  const set = new Set();
  for (const h of existing) if (typeof h === 'string' && h) { set.delete(h); set.add(h); }
  for (const h of added) if (typeof h === 'string' && h) { set.delete(h); set.add(h); }
  const out = [...set];
  return out.length > MAX_SEEN ? out.slice(-MAX_SEEN) : out;
}

function dedupeIssues(list, fallbackSince) {
  const seen = new Set();
  const out = [];
  for (const i of Array.isArray(list) ? list : []) {
    if (!i || typeof i.cli !== 'string' || typeof i.sid !== 'string') continue;
    const key = `${i.cli}\0${i.sid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { cli: i.cli, sid: i.sid, cwd: typeof i.cwd === 'string' ? i.cwd : '', reason: String(i.reason ?? '') };
    const since = typeof i.since === 'string' && Number.isFinite(Date.parse(i.since)) ? i.since : fallbackSince;
    if (since) entry.since = since;
    out.push(entry);
  }
  return out;
}

function attachPendingSince(issues, prevPending, resolvedSinceIso) {
  const prevMap = new Map();
  for (const p of prevPending) {
    if (!p || typeof p.cli !== 'string' || typeof p.sid !== 'string') continue;
    prevMap.set(`${p.cli}\0${p.sid}`, p.since);
  }
  const resolvedMs = Date.parse(resolvedSinceIso);
  return issues.map(i => {
    const key = `${i.cli}\0${i.sid}`;
    const prevSince = prevMap.get(key);
    const prevMs = prevSince ? Date.parse(prevSince) : NaN;
    const since = Number.isFinite(prevMs) && (!Number.isFinite(resolvedMs) || prevMs < resolvedMs)
      ? prevSince
      : resolvedSinceIso;
    return { cli: i.cli, sid: i.sid, cwd: i.cwd, reason: i.reason, since };
  });
}

function readCursor(name, bank) {
  const f = cursorPath(name, bank);
  if (!existsSync(f)) return null;
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    const t = Date.parse(j?.lastRunAt);
    if (!Number.isFinite(t)) {
      console.error(`bank: group learn: cursor ${f}: invalid lastRunAt`);
      return null;
    }
    const iso = new Date(t).toISOString();
    return {
      lastRunAtMs: t,
      cost: Number(j.cost) || 0,
      runs: Number.isInteger(j.runs) && j.runs >= 0 ? j.runs : 0,
      pending: dedupeIssues(j?.pending, iso),
      seen: Array.isArray(j?.seen) ? j.seen.filter(h => typeof h === 'string' && h) : [],
    };
  } catch (e) {
    console.error(`bank: group learn: cursor ${f}: ${/** @type {Error} */ (e).message}`);
    return null;
  }
}

function writeCursor(name, bank, data) {
  initCacheDir(bank);
  const f = cursorPath(name, bank);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data) + '\n');
  renameSync(tmp, f);
}

function snapshotInboxItems(name, raw) {
  const items = [];
  const malformed = [];
  raw.forEach((line, idx) => {
    let o;
    try { o = JSON.parse(line); }
    catch (e) {
      console.error(`bank: group learn: inbox ${name} line ${idx + 1}: ${/** @type {Error} */ (e).message}`);
      malformed.push({ line, idx });
      return;
    }
    if (o && typeof o === 'object' && typeof o.text === 'string') {
      items.push({ id: `i${items.length + 1}`, at: typeof o.at === 'string' ? o.at : '', text: o.text, line, idx });
    } else {
      console.error(`bank: group learn: inbox ${name} line ${idx + 1}: malformed entry`);
      malformed.push({ line, idx });
    }
  });
  return { items, malformed };
}

function loadFiles(name, bank) {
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

const SCAN_SYS = [
  'You read lines a coding agent overheard from the owner of a repo, each with the assistant reply just before it.',
  'Judge every line on its own.',
  'Flag a line only when the owner corrects the agent, states a constraint, gives a recommendation, or repeats a point.',
  'Do not flag a message that only asks for information; a question that also corrects the agent, points out something the agent missed or left inconsistent, states a constraint, gives a recommendation, or repeats a point is still flagged.',
  'For each flagged line output exactly one line: <n> | <owner words> | <narrowest lesson>',
  'Never output the same n more than once; if a message has several points, put them on that one line.',
  'Output only those lines, or NONE.',
].join('\n');

const SCAN_ATTEMPTS = 3;
const SCAN_RETRY_REMINDER = 'Your previous output for this batch was malformed. Output exactly one line per flagged n, never repeating an n; if a message has several points, put them on that one line. Each flagged line must be exactly `<n> | <owner words> | <narrowest lesson>` on one line, or output `NONE` when nothing is flagged.';

function parseScanOutput(text, known, seen, batchNo) {
  const lines = String(text ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error(`scan returned no output for batch ${batchNo}`);
  if (lines.length === 1 && /^NONE$/i.test(lines[0])) return [];
  const out = [];
  const local = new Set();
  for (const line of lines) {
    const m = /^(\d+)\s*\|\s*(.*?)\s*\|\s*(.*)$/.exec(line);
    if (!m) throw new Error(`invalid scan output: ${clipText(line, 160)}`);
    const n = Number(m[1]);
    if (!known.has(n)) throw new Error(`scan output names unknown line ${n}`);
    if (seen.has(n) || local.has(n)) throw new Error(`scan output repeats line ${n}`);
    const lesson = m[3].trim();
    if (!lesson) throw new Error(`scan output has empty lesson for line ${n}`);
    local.add(n);
    out.push({ n, words: m[2].trim(), lesson });
  }
  return out;
}

async function scanMessages({ messages, group, ask }) {
  const repoLabel = makeRepoLabel(group);
  const flags = [];
  const seen = new Set();
  let cost = 0;
  for (let i = 0; i < messages.length; i += 40) {
    const batch = messages.slice(i, i + 40);
    const input = batch.map(m => JSON.stringify({ n: m.n, repo: repoLabel(m.cwd), before: oneLine(m.before), msg: oneLine(m.msg) })).join('\n');
    const known = new Set(batch.map(m => m.n));
    let batchFlags;
    let lastError;
    for (let attempt = 0; attempt < SCAN_ATTEMPTS; attempt++) {
      const system = attempt === 0 ? SCAN_SYS : `${SCAN_SYS}\n${SCAN_RETRY_REMINDER}`;
      const res = await ask({ model: cfg('group_memory.learn_scan_model'), system, input });
      cost += Number(res?.cost) || 0;
      try {
        batchFlags = parseScanOutput(res?.text, known, seen, i / 40 + 1);
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (!batchFlags) throw lastError;
    for (const f of batchFlags) {
      seen.add(f.n);
      flags.push(f);
    }
  }
  return { flags, cost };
}

function sortSystem(name, max, otherGroups = []) {
  const lines = [
    `You maintain the notebook for group ${name} used by a coding agent: guide.md (always loaded) and howto/<file>.md (read on demand).`,
    `Keep guide.md under ${max} characters: move topic-only lines to howto/<file>.md and leave a pointer line \`- When <situation>, read ~/bank/groups/${name}/howto/<file> first.\``,
    'A new line overrules a conflicting old line; never soften a line.',
    'Use the narrowest wording that keeps exact names, paths and ids.',
    'Never propose a dropped line again.',
    "A proposed line states only what the owner's words say, read with the agent reply before them; add no idea, name or limit of your own.",
    'Leads and workers read guide.md, howto files and me.md; they never read the bot files. DROP a line that a bot file limits or overrules, and use REPEAT for a duty of the bot alone, such as handling its items, that a bot file already holds. A rule that leads or workers must also follow is still proposed when only a bot file holds it.',
    'When the owner corrects how the agent worked, propose the rule that would have prevented that mistake, even when the words are a question or name one case.',
    'DROP an order about the content of the task at hand; use UNSURE when the words do not settle whether it lasts.',
    'me.md proposals only; the owner applies them. Do not propose a line for me.md if me.md already covers it; use REPEAT or DROP instead.',
    'Use FACT for a fact the owner states about a system, table, tool or process (for example "table X now refreshes at 6h"); facts are listed for the group\'s bot to verify, never turned into guide lines or knowledge.',
  ];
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

function parseDirectives(text, messages, inboxItems) {
  const byN = new Map(messages.map(m => [m.n, m]));
  const byI = new Map(inboxItems.map(it => [it.id, it]));
  const resolve = id => {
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
    out.push({ id, kind: null, malformed: reason, words: resolve(id)?.words ?? '', reply: resolve(id)?.reply ?? '' });
  };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([^\s|]+)\s*\|\s*(ADD|EDIT|DELETE|REPEAT|ME|FACT|UNSURE|DROP|OTHER_GROUP)\b\s*(?:\|\s*([\s\S]*))?$/.exec(line);
    if (!m) {
      console.error(`bank: group learn: unknown directive: ${clipText(line)}`);
      const lead = /^([^\s|]+)\s*\|/.exec(line);
      if (lead && resolve(lead[1]) !== null) malformedLine(lead[1], `malformed directive for ${lead[1]}`);
      continue;
    }
    const id = m[1], kind = m[2], rest = (m[3] ?? '').trim();
    const found = resolve(id);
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

async function sortDirectives({ name, bank, group, messages, flags, inboxItems, files, cases, ask, otherGroups = [] }) {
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
  const sections = [
    `# me.md\n${meText || '(empty)'}`,
    `# guide.md\n${files.get('guide').text.trim() || '(empty)'}`,
  ];
  if (howtoBlocks.length) sections.push(`# howto files\n${howtoBlocks.join('\n\n')}`);
  sections.push(`# dropped lines (never propose again)\n${droppedLines.length ? droppedLines.map(l => `- ${l}`).join('\n') : '(none)'}`);
  sections.push(...botSections);
  sections.push(`# flagged lines (n | owner words | lesson | repo | date | agent reply before, as a JSON string)\n${flaggedBlocks.length ? flaggedBlocks.join('\n') : '(none)'}`);
  sections.push(`# inbox lines (id | text | text | group | at)\n${inboxBlocks.length ? inboxBlocks.join('\n') : '(none)'}`);
  const max = cfg('group_memory.guide_max_chars');
  const res = await ask({ model: cfg('group_memory.learn_sort_model'), system: sortSystem(name, max, otherGroups), input: sections.join('\n\n') });
  return { directives: parseDirectives(res?.text, messages, inboxItems), cost: Number(res?.cost) || 0 };
}

function loadTarget(files, name, bank, target) {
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

function applyDirectives({ directives, files, cases, name, bank, at, otherGroups = [] }) {
  const changes = [];
  const meProposals = [];
  const facts = [];
  const unsure = [];
  const unsureBy = new Map();
  const plannedCases = [];
  const processedIds = new Set();
  const handoffs = [];
  const idCounts = new Map();
  for (const d of directives) idCounts.set(d.id, (idCounts.get(d.id) || 0) + 1);
  const rejectedIds = new Set();
  const saveCase = spec => { plannedCases.push(spec); };
  const fail = (d, reason) => {
    console.error(`bank: group learn: ${reason}`);
    unsure.push({ text: `not applied: ${reason}`, words: d.words, reply: d.reply });
  };
  for (const d of directives) {
    if (idCounts.get(d.id) > 1) {
      if (!rejectedIds.has(d.id)) {
        rejectedIds.add(d.id);
        console.error(`bank: group learn: duplicate directives for ${d.id}; none applied`);
        unsure.push({ text: `not applied: duplicate directives for ${d.id}`, words: d.words, reply: d.reply });
      }
      continue;
    }
    if (d.malformed) {
      if (!rejectedIds.has(d.id)) {
        rejectedIds.add(d.id);
        console.error(`bank: group learn: ${d.malformed}; none applied`);
        unsure.push({ text: `not applied: ${d.malformed}`, words: d.words, reply: d.reply });
      }
      continue;
    }
    if (d.kind === 'DROP') { processedIds.add(d.id); continue; }
    if (d.kind === 'OTHER_GROUP') {
      if (/^i\d+$/.test(d.id)) { fail(d, `OTHER_GROUP is only allowed for transcript lines, not inbox item ${d.id}`); continue; }
      if (!otherGroups.includes(d.target)) { fail(d, `unknown other group for ${d.id}: ${clipText(d.target, 80)}`); continue; }
      processedIds.add(d.id);
      handoffs.push({ id: d.id, toGroup: d.target, reason: d.text, words: d.words, reply: d.reply });
      continue;
    }
    if (d.kind === 'UNSURE') { unsure.push({ text: d.text, words: d.words, reply: d.reply }); unsureBy.set(d.id, d.text); processedIds.add(d.id); continue; }
    if (d.kind === 'REPEAT') { saveCase({ text: d.words, lesson: d.text, at }); processedIds.add(d.id); continue; }
    if (d.kind === 'ME') {
      const line = String(d.text ?? '').trim();
      if (!line) { fail(d, `empty ME directive for ${d.id}`); continue; }
      meProposals.push({ line, words: d.words, reply: d.reply });
      saveCase({ text: d.words, lesson: line, at });
      processedIds.add(d.id);
      continue;
    }
    if (d.kind === 'FACT') {
      const line = String(d.text ?? '').trim();
      if (!line) { fail(d, `empty FACT directive for ${d.id}`); continue; }
      facts.push({ text: line, words: d.words, reply: d.reply });
      processedIds.add(d.id);
      continue;
    }
    const entry = loadTarget(files, name, bank, d.target);
    if (!entry) { fail(d, `unknown or invalid target for ${d.id}: ${clipText(d.target, 80)}`); continue; }
    if (d.kind === 'ADD') {
      const line = String(d.text ?? '').trim();
      if (!line) { fail(d, `empty ADD directive for ${d.id}`); continue; }
      if (isDroppedLine(cases, line)) {
        console.error(`bank: group learn: skipped dropped line for ${d.id}`);
        unsure.push({ text: 'skipped dropped line', words: d.words, reply: d.reply });
        processedIds.add(d.id);
        continue;
      }
      if (hasLine(entry.text, line)) { saveCase({ text: d.words, lesson: stripDash(line), at }); processedIds.add(d.id); continue; }
      entry.text = appendLine(entry.text, line);
      changes.push({ id: d.id, file: entry.label, before: '(none)', after: `- ${stripDash(line)}`, words: d.words, reply: d.reply });
      saveCase({ text: d.words, lesson: stripDash(line), at });
      processedIds.add(d.id);
      continue;
    }
    if (d.kind === 'EDIT') {
      const oldRaw = String(d.oldText ?? '').trim();
      const newLine = stripDash(String(d.text ?? '')).trim();
      if (!oldRaw || !newLine) { fail(d, `empty EDIT directive for ${d.id}`); continue; }
      if (isDroppedLine(cases, newLine) || isDroppedLine(cases, oldRaw)) {
        console.error(`bank: group learn: skipped dropped line for ${d.id}`);
        unsure.push({ text: 'skipped dropped line', words: d.words, reply: d.reply });
        processedIds.add(d.id);
        continue;
      }
      const lines = entry.text.split('\n');
      const idx = findLineIndex(lines, oldRaw);
      if (idx < 0) { fail(d, `line not found for edit in ${entry.label}: ${clipText(oldRaw, 120)}`); continue; }
      const oldLine = lines[idx];
      const replaced = replaceLine(oldLine, newLine);
      lines[idx] = replaced;
      entry.text = lines.join('\n');
      changes.push({ id: d.id, file: entry.label, before: oldLine, after: replaced, words: d.words, reply: d.reply });
      saveCase({ text: d.words, lesson: newLine, at });
      processedIds.add(d.id);
      continue;
    }
    if (d.kind === 'DELETE') {
      const rawText = String(d.text ?? '').trim();
      if (!rawText) { fail(d, `empty DELETE directive for ${d.id}`); continue; }
      const lines = entry.text.split('\n');
      const idx = findLineIndex(lines, rawText);
      if (idx < 0) { fail(d, `line not found for delete in ${entry.label}: ${clipText(rawText, 120)}`); continue; }
      const removed = lines[idx];
      lines.splice(idx, 1);
      entry.text = lines.join('\n');
      changes.push({ id: d.id, file: entry.label, before: removed, after: '(removed)', words: d.words, reply: d.reply });
      saveCase({ text: d.words, lesson: stripDash(rawText), at });
      processedIds.add(d.id);
    }
  }
  return { changes, meProposals, facts, unsure, unsureBy, plannedCases, processedIds, handoffs };
}

function diffLines(before, after) {
  const toLines = t => (t === '' ? [] : String(t).replace(/\n$/, '').split('\n'));
  const a = toLines(before), b = toLines(after);
  const bCount = new Map();
  for (const l of b) bCount.set(l, (bCount.get(l) || 0) + 1);
  const removed = [];
  for (const l of a) {
    const c = bCount.get(l) || 0;
    if (c > 0) bCount.set(l, c - 1);
    else removed.push(l);
  }
  const aCount = new Map();
  for (const l of a) aCount.set(l, (aCount.get(l) || 0) + 1);
  const added = [];
  for (const l of b) {
    const c = aCount.get(l) || 0;
    if (c > 0) aCount.set(l, c - 1);
    else added.push(l);
  }
  return [...removed.map(l => `- ${l}\n`), ...added.map(l => `+ ${l}\n`)].join('');
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function replyLine(reply) {
  const tail = oneLine(reply).slice(-cfg('group_memory.report_reply_max_chars'));
  return `agent reply: ${tail ? JSON.stringify(tail) : 'none'}`;
}

function buildReport({ name, untilMs, files, changes, meProposals, unsure, unsureBy, facts = [], issues = [], proposeOnly = false }) {
  if (!changes.length && !meProposals.length && !unsure.length && !facts.length && !issues.length) return `${name}: Nothing changed.`;
  const lines = [`# Learning report ${name} ${today(new Date(untilMs))}`];
  for (const ch of changes) {
    lines.push(proposeOnly ? `- ${ch.file} (proposed, not applied)` : `- ${ch.file}`);
    lines.push(`  - before: ${oneLine(ch.before || '(none)')}`);
    lines.push(`    after: ${oneLine(ch.after || '(none)')}`);
    lines.push(`    ${replyLine(ch.reply)}`);
    lines.push(`    owner words: "${oneLine(ch.words)}"`);
    lines.push(`    unsure: ${unsureBy.has(ch.id) ? oneLine(unsureBy.get(ch.id)) : 'none'}`);
  }
  if (facts.length) {
    lines.push('## Facts the owner stated');
    for (const f of facts) lines.push(`- ${oneLine(f.text)} (owner words: "${oneLine(f.words)}")`, `  - ${replyLine(f.reply)}`);
  }
  for (const p of meProposals) lines.push(`- me.md proposal (not applied): ${oneLine(p.line)} (owner words: "${oneLine(p.words)}")`, `  - ${replyLine(p.reply)}`);
  for (const u of unsure) lines.push(`- unsure: ${oneLine(u.text)} (owner words: "${oneLine(u.words)}")`, `  - ${replyLine(u.reply)}`);
  if (issues.length) {
    lines.push('## Unreadable records');
    for (const i of issues) lines.push(`- ${i.cli} ${i.sid}${i.cwd ? ` in ${i.cwd}` : ''}: ${i.reason} (will be retried next run)`);
  }
  const finalGuide = files.get('guide').text;
  const max = cfg('group_memory.guide_max_chars');
  if (finalGuide.length > max) lines.push(`- note: guide.md is ${finalGuide.length} characters (over ${max})`);
  return lines.join('\n');
}

/** @param {{ name: string, bank?: string, dry?: boolean, nowMs?: number, sinceMs?: number, ask?: any, reader?: any, writeReport?: (result: any) => void, otherGroups?: string[] }} opts */
export async function learnGroup({ name, bank = BANK, dry = false, nowMs = Date.now(), sinceMs, ask = askClaude, reader = readOwnerMessages, writeReport, otherGroups = [] }) {
  const untilMs = nowMs;
  const at = new Date(untilMs).toISOString();
  let cost = 0;
  let pendingIssues = [];
  const prevCursor = readCursor(name, bank);
  const resolvedSince = sinceMs === undefined ? (prevCursor ? prevCursor.lastRunAtMs : firstRunSinceMs(nowMs)) : sinceMs;
  const resolvedSinceIso = new Date(resolvedSince).toISOString();
  const advanceLastRunAt = sinceMs === undefined || prevCursor === null || sinceMs <= prevCursor.lastRunAtMs;
  const prevRuns = prevCursor?.runs ?? 0;
  const runNumber = prevRuns + 1;
  const prevPending = prevCursor?.pending ?? [];
  const prevSeen = prevCursor?.seen ?? [];
  const prevSeenSet = new Set(prevSeen);
  const group = readGroups(bank).find(g => g.name === name);
  if (!group) throw new Error(missingGroupError(name, bank));
  const proposeOnly = !group.autoApply;
  try {
    const snapshotRaw = snapshotInboxRaw(name, bank);
    const { items: inboxItems, malformed } = snapshotInboxItems(name, snapshotRaw);
    const files = loadFiles(name, bank);
    const inGroup = buildInGroup(group);
    const issues = [];
    const rawMessages = reader({ inGroup, sinceMs: resolvedSince, untilMs: untilMs + 1, retry: prevPending, onIssue: i => issues.push(i) });
    const messages = rawMessages.filter(r => !prevSeenSet.has(messageFingerprint(r)));
    pendingIssues = attachPendingSince(dedupeIssues(issues), prevPending, resolvedSinceIso);
    if (!messages.length && !inboxItems.length) {
      const unsure = malformed.map(m => ({ text: 'malformed inbox line kept', words: clipText(m.line, 200), reply: '' }));
      const report = buildReport({ name, untilMs, files, changes: [], meProposals: [], unsure, unsureBy: new Map(), issues: pendingIssues });
      const result = { group: name, report, diff: '', cost: 0, changed: [], meProposals: [], unsure, issues: pendingIssues, handoffs: [], acceptedMsgKeys: [] };
      if (!dry) {
        writeReport?.(result);
        const nextLastRunAt = advanceLastRunAt ? at : new Date(prevCursor.lastRunAtMs).toISOString();
        writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost: 0, runs: prevRuns, pending: pendingIssues, seen: prevSeen });
      }
      return result;
    }
    const casesBefore = existsSync(casesPath(name, bank)) ? readFileSync(casesPath(name, bank), 'utf8') : '';
    const flags = [];
    if (messages.length) {
      const scan = await scanMessages({ messages, group, ask });
      cost += scan.cost;
      flags.push(...scan.flags);
    }
    const cases = readCases(name, bank);
    let directives = [];
    if (flags.length || inboxItems.length) {
      const sorted = await sortDirectives({ name, bank, group, messages, flags, inboxItems, files, cases, ask, otherGroups });
      cost += sorted.cost;
      directives = sorted.directives;
    }
    const applied = applyDirectives({ directives, files, cases, name, bank, at, otherGroups });
    const processedIds = applied.processedIds;
    const byN = new Map(messages.map(m => [m.n, m]));
    const handoffIds = new Set(applied.handoffs.map(h => h.id));
    const handoffs = applied.handoffs.map(h => {
      const m = /^\d+$/.test(h.id) ? byN.get(Number(h.id)) : undefined;
      return { ...h, msgKey: m ? messageFingerprint(m) : '' };
    });
    const flaggedNs = new Set(flags.map(f => f.n));
    const newlySeen = [];
    const acceptedMsgKeys = [];
    for (const m of messages) {
      const id = String(m.n);
      const fp = messageFingerprint(m);
      if (!flaggedNs.has(m.n)) {
        newlySeen.push(fp);
      } else if (processedIds.has(id)) {
        newlySeen.push(fp);
        if (!handoffIds.has(id)) acceptedMsgKeys.push(fp);
      }
    }
    const nextSeen = mergeSeen(prevSeen, newlySeen);
    const keptInbox = inboxItems.filter(it => !processedIds.has(it.id));
    const unprocessedFlags = flags.filter(f => !processedIds.has(String(f.n)));
    const warnings = [
      ...keptInbox.map(it => ({ text: 'unprocessed inbox line kept', words: it.text, reply: '' })),
      ...malformed.map(m => ({ text: 'malformed inbox line kept', words: clipText(m.line, 200), reply: '' })),
      ...unprocessedFlags.map(f => ({ text: 'unprocessed flagged line; cursor not advanced', words: f.words, reply: byN.get(f.n)?.before ?? '' })),
    ];
    const unsure = [...applied.unsure, ...warnings];
    const mutatedFiles = [...files.values()].filter(e => e.text !== e.before);
    const writtenFiles = proposeOnly ? [] : mutatedFiles;
    const diff = (dry ? mutatedFiles : writtenFiles).map(e => `--- ${e.label}\n${diffLines(e.before, e.text)}`).join('');
    const report = buildReport({ name, untilMs, files, changes: applied.changes, meProposals: applied.meProposals, unsure, unsureBy: applied.unsureBy, facts: applied.facts, issues: pendingIssues, proposeOnly });
    const result = {
      group: name, report, diff, cost,
      changed: dry ? [] : writtenFiles.map(e => e.label),
      meProposals: applied.meProposals,
      unsure,
      issues: pendingIssues,
      handoffs,
      acceptedMsgKeys,
    };
    if (dry) return result;
    const processedRaw = snapshotRaw.filter((_, idx) => {
      const it = inboxItems.find(i => i.idx === idx);
      return !!it && processedIds.has(it.id);
    });
    const allInputProcessed = keptInbox.length === 0 && unprocessedFlags.length === 0;
    const shouldAdvance = allInputProcessed && advanceLastRunAt;
    const commit = withGroupWriteLock(name, bank, () => {
      snapshotInboxRaw(name, bank);
      for (const e of files.values()) {
        const current = existsSync(e.path) ? readFileSync(e.path, 'utf8') : '';
        if (current !== e.before) return { error: 'file changed during the run; retry' };
      }
      const casesNow = existsSync(casesPath(name, bank)) ? readFileSync(casesPath(name, bank), 'utf8') : '';
      if (casesNow !== casesBefore) return { error: 'file changed during the run; retry' };
      writeReport?.(result);
      for (const e of writtenFiles) writeAtomic(e.path, e.text);
      for (const spec of applied.plannedCases) recordCase(name, spec, bank);
      if (processedRaw.length) clearProcessedInbox(name, processedRaw, bank);
      const nextRuns = shouldAdvance && (flags.length || inboxItems.length) ? runNumber : prevRuns;
      const nextLastRunAt = shouldAdvance ? at : new Date(prevCursor ? prevCursor.lastRunAtMs : resolvedSince).toISOString();
      writeCursor(name, bank, { lastRunAt: nextLastRunAt, cost, runs: nextRuns, pending: pendingIssues, seen: nextSeen });
      return {};
    });
    if (commit.error) {
      console.error(`bank: group learn: ${name}: ${commit.error}`);
      return { group: name, report: '', diff: '', cost, changed: [], meProposals: [], unsure: [], issues: pendingIssues, handoffs: [], acceptedMsgKeys: [], error: commit.error };
    }
    return result;
  } catch (e) {
    console.error(`bank: group learn: ${name}: ${/** @type {Error} */ (e).message}`);
    return { group: name, report: '', diff: '', cost, changed: [], meProposals: [], unsure: [], issues: pendingIssues, handoffs: [], acceptedMsgKeys: [], error: /** @type {Error} */ (e).message };
  }
}

function parseSince(value, nowMs) {
  let m = /^(\d+)d$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 86400000;
  m = /^(\d+)h$/.exec(value);
  if (m) return nowMs - Number(m[1]) * 3600000;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function parseLearnArgs(args) {
  const o = { group: '', dry: false, since: undefined, nowMs: undefined };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry') o.dry = true;
    else if (a === '--group') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --group needs a name' };
      o.group = args[++i];
    } else if (a === '--since') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --since needs a value' };
      o.since = args[++i];
    } else if (a === '--now') {
      if (i + 1 >= args.length) return { error: 'bank: group learn: --now needs an ISO time' };
      const t = Date.parse(args[++i]);
      if (!Number.isFinite(t)) return { error: 'bank: group learn: invalid --now' };
      o.nowMs = t;
    } else return { error: `bank: group learn: unknown argument ${a}` };
  }
  return o;
}

const absentCode = code => code === 'ENOENT' || code === 'ENOTDIR';

function groupDirStat(name, bank) {
  try { return { stat: lstatSync(groupDir(name, bank)) }; }
  catch (e) {
    if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) return { missing: true };
    return { error: /** @type {Error} */ (e).message };
  }
}

function missingGroupError(name, bank) {
  const st = groupDirStat(name, bank);
  if (st.error) return `group ${name}: ${st.error}`;
  if (st.missing || !st.stat.isDirectory()) return `group ${name} not found`;
  const groupFile = join(groupDir(name, bank), 'group.json');
  try { readFileSync(groupFile, 'utf8'); }
  catch (e) {
    if (absentCode(/** @type {NodeJS.ErrnoException} */ (e)?.code)) return `group ${name} not found`;
    return `group ${name}: ${/** @type {Error} */ (e).message}`;
  }
  return `group ${name}: invalid group.json`;
}

function isGroupEntry(root, entry) {
  if (!entry.isDirectory()) return false;
  const groupFile = join(root, entry.name, 'group.json');
  try { lstatSync(groupFile); return true; }
  catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
    return !absentCode(code);
  }
}

function groupNames(bank) {
  const root = groupsRoot(bank);
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch (e) {
    return { names: [], error: `${root}: ${/** @type {Error} */ (e).message}` };
  }
  return { names: entries.filter(e => isGroupEntry(root, e)).map(e => e.name).sort(), error: '' };
}

function sharedBotsMap(bank, listedNames) {
  const listed = new Set(listedNames);
  const byBot = new Map();
  let groups = [];
  try { groups = readGroups(bank).filter(g => listed.has(g.name)); }
  catch { return new Map(); }
  for (const g of groups) {
    for (const b of g.bots) {
      const key = realOrSelf(resolve(b));
      const set = byBot.get(key) || new Set();
      set.add(g.name);
      byBot.set(key, set);
    }
  }
  const peers = new Map();
  for (const name of listedNames) peers.set(name, new Set());
  for (const set of byBot.values()) {
    if (set.size < 2) continue;
    for (const a of set) {
      for (const b of set) {
        if (a !== b) peers.get(a)?.add(b);
      }
    }
  }
  const out = new Map();
  for (const [name, set] of peers) out.set(name, [...set].sort());
  return out;
}

/** @param {string[]} [args] @param {{ bank?: string, ask?: any, reader?: any, out?: (s: string) => void }} [opts] */
export async function runLearn(args = [], { bank = BANK, ask, reader, out = s => writeFileSync(1, s) } = {}) {
  const opts = parseLearnArgs(args);
  if (opts.error) { console.error(usageError('group', `${opts.error}\n${LEARN_USAGE}`)); return 2; }
  const nowMs = opts.nowMs ?? Date.now();
  let sinceMs;
  if (opts.since !== undefined) {
    const parsed = parseSince(opts.since, nowMs);
    if (parsed === null) { console.error(usageError('group', `bank: group learn: invalid --since ${opts.since}\n${LEARN_USAGE}`)); return 2; }
    sinceMs = parsed;
  }
  const listed = groupNames(bank);
  if (listed.error) {
    console.error(`bank: group learn: ${listed.error}`);
    return 1;
  }
  const listedNames = listed.names;
  const peersByGroup = sharedBotsMap(bank, listedNames);
  const names = [...listedNames];
  if (opts.group) {
    if (!listedNames.includes(opts.group)) { console.error(usageError('group', `bank: group learn: unknown group ${opts.group}`)); return 2; }
    names.length = 0;
    names.push(opts.group);
  }
  const tryOut = s => {
    try { out(s); return true; }
    catch (e) { console.error(`bank: group learn: output failed: ${/** @type {Error} */ (e).message}`); return false; }
  };
  let code = 0;
  const results = [];
  for (const name of names) {
    if (!tryOut(`# Group ${name}\n`)) return 1;
    const writeReport = opts.dry ? undefined : res => {
      out(res.report.endsWith('\n') ? res.report : `${res.report}\n`);
      out(`Cost: $${res.cost.toFixed(4)}\n`);
    };
    const otherGroups = peersByGroup.get(name) ?? [];
    let res;
    try {
      res = await learnGroup({ name, bank, dry: opts.dry, nowMs, sinceMs, ask, ...(reader ? { reader } : {}), writeReport, otherGroups });
    } catch (e) {
      console.error(`bank: group learn: ${name}: ${/** @type {Error} */ (e).message}`);
      tryOut(`${name}: error: ${/** @type {Error} */ (e).message}\n`);
      code = 1;
      continue;
    }
    if (res.error) {
      tryOut(`${name}: error: ${res.error}\n`);
      code = 1;
      continue;
    }
    results.push(res);
    if (opts.dry) {
      const diff = !res.diff || res.diff.endsWith('\n') ? res.diff : `${res.diff}\n`;
      const report = res.report.endsWith('\n') ? res.report : `${res.report}\n`;
      if (!tryOut(`${diff}${report}Cost: $${res.cost.toFixed(4)}\n`)) return 1;
    }
  }
  const byKey = new Map();
  for (const res of results) {
    for (const h of res.handoffs ?? []) {
      if (!h.msgKey) continue;
      const entry = byKey.get(h.msgKey) || { words: h.words, reply: h.reply, handoffs: new Set(), accepted: new Set() };
      entry.words = h.words;
      entry.reply = h.reply;
      entry.handoffs.add(res.group);
      byKey.set(h.msgKey, entry);
    }
    for (const key of res.acceptedMsgKeys ?? []) {
      const entry = byKey.get(key) || { words: '', reply: '', handoffs: new Set(), accepted: new Set() };
      entry.accepted.add(res.group);
      byKey.set(key, entry);
    }
  }
  for (const entry of byKey.values()) {
    if (entry.handoffs.size === 0 || entry.accepted.size > 0) continue;
    const text = `handed off by ${[...entry.handoffs].sort().join(', ')} and accepted by no group`;
    for (const res of results) {
      if (entry.handoffs.has(res.group)) res.unsure.push({ text, words: entry.words, reply: entry.reply });
    }
    if (!tryOut(`- unsure: ${text} (owner words: "${oneLine(entry.words)}")\n  - ${replyLine(entry.reply)}\n`)) return 1;
  }
  return code;
}
