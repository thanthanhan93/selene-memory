// Owner messages entity: the one owner of reading owner messages from the Claude, opencode and agy stores.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from '../infra/roots.mjs';
import { cfg } from '../infra/config.mjs';
import { opencodeDbPath } from '../infra/opencode-db.mjs';
import { orcaClaudeProfilesDir } from './bot.mjs';

const claudeProjectsDir = () => join(cfg('paths.claude_config_dir') || join(HOME, '.claude'), 'projects');
const agyDir = () => cfg('paths.agy_dir') || join(HOME, '.gemini', 'antigravity-cli');

const HARD_SYSTEM = /^\s*(?:<(?:task-notification|command-name|command-message|command-args|local-command-caveat|local-command-stdout|local-command-stderr|system-reminder|bash-input|bash-stdout|bash-stderr)(?:\s|>|\/)|This session is being continued from a previous conversation|Base directory for this skill:|## First run\b|\[(?:Request from bot|Orca rules update:|Orca sent this automation run|Conversation context carried over)|You have \d+ orchestration|You are working inside Orca, a multi-agent IDE|You are the dispatcher\b|You are responding in the shared group\b|Generate a short git branch name|─+ ?From:|From: (?:ORCA_|TERM_)|TASK_ID(?:\s*[:=]|\s*$)|Dispatch ID(?:\s*[:=]|\s*$)|worker_done(?:\s+id\s*=|\s*[:=]|\s*$)|spawned by another session)/;

const MEMORY_LABEL = /^(?:Added|Removed|Changed|New|Deleted|Files|Notes):/;

/** @param {string[]} lines @param {number} start */
function fenceEnd(lines, start) {
  if (lines[start].trim() !== '<<<') return -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '>>>') return i;
  }
  return -1;
}

/** @param {string[]} lines @param {number} start */
function orcaNoteEnd(lines, start) {
  const t = lines[start].trim();
  if (!t.startsWith('[Orca:')) return -1;
  if (t.endsWith(']')) return start;
  if (!t.endsWith(':')) return -1;
  if ((lines[start + 1] || '').trim() !== '<<<') return -1;
  const blockEnd = fenceEnd(lines, start + 1);
  if (blockEnd < 0) return -1;
  const close = lines[blockEnd + 1];
  if (close === undefined || !close.trim().endsWith(']')) return -1;
  return blockEnd + 1;
}

/** @param {string} text */
function stripOrcaBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let machine = true;
  let memory = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) {
      if (!machine) out.push(lines[i]);
      continue;
    }
    const noteEnd = orcaNoteEnd(lines, i);
    if (noteEnd >= 0) {
      i = noteEnd;
      machine = true;
      memory = false;
      continue;
    }
    if (t.startsWith('[Orca:') && !t.endsWith(']') && !t.endsWith(':')) {
      const close = t.indexOf(']');
      if (close > 0 && t.indexOf(']', close + 1) < 0) {
        const rest = t.slice(close + 1).trim();
        if (rest) {
          machine = false;
          memory = false;
          out.push(rest);
        } else {
          machine = true;
          memory = false;
        }
        continue;
      }
    }
    if (t.endsWith(']') && (t.startsWith('[Your MEMORY.md') || t.startsWith('[Your memory/') || t.startsWith('[Your SOUL.md'))) {
      memory = t.startsWith('[Your MEMORY.md') || t.startsWith('[Your memory/');
      machine = true;
      continue;
    }
    if (machine && t === '<<<') {
      const end = fenceEnd(lines, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (memory && MEMORY_LABEL.test(t)) continue;
    machine = false;
    memory = false;
    out.push(lines[i]);
  }
  return out.join('\n');
}

/** @param {string} text */
function commandText(text) {
  if (!/^\s*<command-(?:name|message|args)\b/.test(text)) return null;
  const m = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
  return m ? m[1].trim() : '';
}

/** @param {unknown} text */
function ownWords(text) {
  let s = String(text ?? '');
  const m = s.match(/Original human instruction[^\n]*:\n([\s\S]*)$/);
  if (m) s = m[1];
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  s = s.replace(/<quoted_room_history>[\s\S]*?<\/quoted_room_history>/g, '');
  s = stripOrcaBlocks(s);
  const args = commandText(s);
  if (args !== null) s = args;
  return s.trim();
}

const MACHINE_ORIGIN_KINDS = new Set([
  'system', 'task-notification', 'coordinator', 'automation', 'dispatch', 'peer', 'agent', 'bot', 'cron', 'hook', 'tool',
]);

/** @param {any} row @param {string} cleanedMsg */
function classifyProvenance(row, cleanedMsg) {
  if (row.isMeta === true) return { provenance: 'machine', provenanceReason: 'is_meta' };
  if (row.isSidechain === true) return { provenance: 'machine', provenanceReason: 'is_sidechain' };
  const originKind = typeof row.originKind === 'string' ? row.originKind : '';
  if (originKind) {
    const k = originKind.toLowerCase();
    if (k === 'human' || k === 'user') return { provenance: 'owner', provenanceReason: 'human_origin' };
    return { provenance: 'machine', provenanceReason: 'origin_non_human' };
  }
  const turnOrigin = typeof row.turnOrigin === 'string' ? row.turnOrigin : '';
  if (turnOrigin) {
    const t = turnOrigin.toLowerCase();
    if (t === 'user' || t === 'human') return { provenance: 'owner', provenanceReason: 'turn_origin_human' };
    if (MACHINE_ORIGIN_KINDS.has(t)) return { provenance: 'machine', provenanceReason: 'turn_origin_machine' };
  }
  if (HARD_SYSTEM.test(cleanedMsg)) return { provenance: 'machine', provenanceReason: 'dispatch_header' };
  if (row.promptSource === 'user' || row.promptSource === 'human') return { provenance: 'owner', provenanceReason: 'prompt_source_user' };
  if (row.cli === 'claude' || row.cli === 'opencode' || row.cli === 'agy') {
    return { provenance: 'owner', provenanceReason: 'transcript_user' };
  }
  return { provenance: 'unknown', provenanceReason: 'unknown' };
}

/** @param {unknown} rows */
function filterOwnerMessages(rows) {
  const list = [];
  let rowIndex = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    rowIndex++;
    if (!r || typeof r.msg !== 'string') continue;
    const msg = ownWords(r.msg);
    if (!msg) continue;
    const { provenance, provenanceReason } = classifyProvenance(r, msg);
    if (provenance === 'machine') continue;
    const session = typeof r.session === 'string' && r.session ? r.session : (typeof r.sid === 'string' && r.sid ? r.sid : null);
    const sourceEventId = typeof r.sourceEventId === 'string' && r.sourceEventId ? r.sourceEventId : `row:${rowIndex}`;
    const sourceId = `${r.cli}:${session ?? 'unknown'}:${sourceEventId}`;
    list.push({ ...r, msg, session, sourceEventId, sourceId, provenance, provenanceReason });
  }
  const openings = new Map();
  for (const r of list) {
    if (r.msg.length < 80) continue;
    const key = r.msg.slice(0, 80);
    const sids = openings.get(key) || new Set();
    sids.add(r.sid);
    openings.set(key, sids);
  }
  const templated = new Set();
  for (const [key, sids] of openings) if (sids.size >= 3) templated.add(key);
  const seen = new Set();
  const kept = [];
  for (const r of list) {
    if (r.msg.length >= 80 && templated.has(r.msg.slice(0, 80))) continue;
    if (seen.has(r.sourceId)) continue;
    seen.add(r.sourceId);
    const hasTime = Number.isFinite(r.ms);
    const ms = hasTime ? Number(r.ms) : 0;
    const at = hasTime ? new Date(ms).toISOString() : null;
    kept.push({ ...r, ms, at, d: hasTime ? at.slice(0, 16) : '' });
  }
  kept.sort((a, b) => a.ms - b.ms);
  return kept.map((r, i) => ({
    n: i + 1,
    ms: r.ms,
    d: r.d,
    cli: r.cli,
    cwd: r.cwd,
    before: String(r.before || '').slice(-2500),
    msg: r.msg,
    sid: r.sid,
    sourceId: r.sourceId,
    sourceEventId: r.sourceEventId,
    session: r.session,
    provenance: r.provenance,
    provenanceReason: r.provenanceReason,
    at: r.at,
  }));
}

/** @param {unknown} content @returns {string} */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
}

class OwnerMessagesError extends Error {}
/** @param {string} scope @param {unknown} e */
function fail(scope, e) {
  const msg = /** @type {Error} */ (e).message;
  console.error(`bank: owner messages: ${scope}: ${msg}`);
  return new OwnerMessagesError(`owner messages: ${scope}: ${msg}`, { cause: e });
}

/** @param {unknown} e @returns {boolean} */
const missing = e => {
  const code = /** @type {NodeJS.ErrnoException} */ (e)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** @param {unknown} value */
function agyTimeMs(value) {
  if (typeof value !== 'string') return NaN;
  const s = value.trim();
  if (!s) return NaN;
  const ms = Date.parse(s.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : NaN;
}

/** @param {string} file @param {(reason: string) => void} [onLineIssue] */
function readJsonl(file, onLineIssue = () => {}) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (e) { throw fail(file, e); }
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); }
    catch (e) { onLineIssue(`line ${i + 1}: ${/** @type {Error} */ (e).message}`); continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { onLineIssue(`line ${i + 1}: malformed JSONL record`); continue; }
    out.push({ rec: o, lineIndex: i + 1 });
  }
  return out;
}

function orcaProjectsDirs(home) {
  const base = orcaClaudeProfilesDir(home);
  let names;
  try { names = readdirSync(base); }
  catch (e) {
    if (missing(e)) return [];
    throw fail(base, e);
  }
  const out = [];
  for (const n of names) {
    const d = join(base, n, 'home', 'projects');
    let st;
    try { st = statSync(d); }
    catch (e) {
      if (missing(e)) continue;
      throw fail(d, e);
    }
    if (!st.isDirectory()) throw fail(d, new Error('not a directory'));
    out.push(d);
  }
  return out;
}

/** @param {any} r @param {string} [originKind] */
function claudeMeta(r, originKind) {
  const kind = originKind ?? (typeof r.origin?.kind === 'string' ? r.origin.kind : undefined);
  return {
    ...(typeof r.promptSource === 'string' ? { promptSource: r.promptSource } : {}),
    ...(typeof r.turnOrigin === 'string' ? { turnOrigin: r.turnOrigin } : {}),
    ...(typeof r.entrypoint === 'string' ? { entrypoint: r.entrypoint } : {}),
    ...(typeof kind === 'string' && kind ? { originKind: kind } : {}),
  };
}

/**
 * @param {string} file
 * @param {(cwd: string) => boolean} inGroup
 * @param {number} sinceMs
 * @param {Set<string>} [retryClaude]
 * @param {(issue: { cli: string, sid: string, cwd: string, reason: string }) => void} [onIssue]
 */
function readClaudeFile(file, inGroup, sinceMs, retryClaude = new Set(), onIssue = () => {}) {
  let st;
  try { st = statSync(file); }
  catch (e) { throw fail(file, e); }
  const retried = retryClaude.has(file);
  if (!st.isFile() || (!retried && st.mtimeMs < sinceMs)) return [];
  /** @type {string[]} */
  const lineIssues = [];
  const entries = readJsonl(file, reason => lineIssues.push(reason));
  const cwd = (entries.find(e => typeof e.rec.cwd === 'string') || {}).rec?.cwd || '';
  if (!cwd || !inGroup(cwd)) return [];
  for (const reason of lineIssues) onIssue({ cli: 'claude', sid: file, cwd, reason });
  const userOwned = new Set();
  for (const { rec: r } of entries) {
    if (r.type !== 'user' || r.isSidechain === true || r.isMeta === true) continue;
    const own = ownWords(textOf(r.message?.content));
    if (own && !HARD_SYSTEM.test(own)) userOwned.add(own);
  }
  const out = [];
  let before = '';
  for (const { rec: r, lineIndex } of entries) {
    if (r.isSidechain === true || r.isMeta === true) continue;
    const sourceEventId = typeof r.uuid === 'string' && r.uuid
      ? r.uuid
      : (typeof r.id === 'string' && r.id ? r.id : `line:${lineIndex}`);
    const session = typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : file;
    if (r.type === 'attachment') {
      const a = r.attachment;
      if (a?.type !== 'queued_command' || a.origin?.kind !== 'human') continue;
      const text = textOf(a.prompt);
      if (!text || userOwned.has(ownWords(text))) continue;
      out.push({ ms: Date.parse(r.timestamp), cli: 'claude', sid: file, session, sourceEventId, cwd, before, msg: text, ...claudeMeta(r, a.origin?.kind) });
      continue;
    }
    const text = textOf(r.message?.content);
    if (!text) continue;
    if (r.type === 'assistant') { if (text.trim() !== 'NO_REPLY') before = text; continue; }
    if (r.type !== 'user') continue;
    out.push({ ms: Date.parse(r.timestamp), cli: 'claude', sid: file, session, sourceEventId, cwd, before, msg: text, ...claudeMeta(r) });
  }
  return out;
}

/**
 * @param {string[]} roots
 * @param {(cwd: string) => boolean} inGroup
 * @param {number} sinceMs
 * @param {Set<string>} [retryClaude]
 * @param {(issue: { cli: string, sid: string, cwd: string, reason: string }) => void} [onIssue]
 */
function readClaudeRows(roots, inGroup, sinceMs, retryClaude = new Set(), onIssue = () => {}) {
  const out = [];
  for (const root of roots || []) {
    let entries;
    try { entries = readdirSync(root); }
    catch (e) {
      if (missing(e)) continue;
      throw fail(root, e);
    }
    for (const d of entries) {
      const dir = join(root, d);
      let files;
      try { files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort(); }
      catch (e) {
        if (missing(e)) continue;
        throw fail(dir, e);
      }
      for (const f of files) out.push(...readClaudeFile(join(dir, f), inGroup, sinceMs, retryClaude, onIssue));
    }
  }
  return out;
}

/**
 * @param {string} dbPath
 * @param {(cwd: string) => boolean} inGroup
 * @param {number} sinceMs
 * @param {Set<string>} [retryOpencode]
 * @param {(issue: { cli: string, sid: string, cwd: string, reason: string }) => void} [onIssue]
 */
function readOpencodeRows(dbPath, inGroup, sinceMs, retryOpencode = new Set(), onIssue = () => {}) {
  if (!dbPath) return [];
  try { statSync(dbPath); }
  catch (e) {
    if (missing(e)) return [];
    throw fail(dbPath, e);
  }
  let db;
  const out = [];
  let error = null;
  try {
    db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath, { readOnly: true });
    const sessions = db.prepare("select s.id, s.directory from session_v2 s where s.parent_id is null and exists (select 1 from session_message m where m.session_id = s.id and m.type in ('user','assistant') and m.time_created >= ?)").all(sinceMs);
    if (retryOpencode.size) {
      const seenSids = new Set(sessions.map(s => s.id));
      const stmt = db.prepare('select id, directory from session_v2 where id = ? and parent_id is null');
      for (const rid of retryOpencode) {
        if (seenSids.has(rid)) continue;
        const row = stmt.get(rid);
        if (row) { sessions.push(row); seenSids.add(rid); }
      }
    }
    for (const s of sessions) {
      if (!s.directory || !inGroup(s.directory)) continue;
      const msgs = db.prepare("select id, type, time_created as ms, data from session_message where session_id = ? and type in ('user','assistant') order by time_created, id").all(s.id);
      let before = '';
      for (const m of msgs) {
        let j;
        try { j = JSON.parse(m.data); }
        catch (e) { onIssue({ cli: 'opencode', sid: s.id, cwd: s.directory, reason: `message parse failed: ${/** @type {Error} */ (e).message}` }); continue; }
        const text = j?.text ?? textOf(j?.content);
        if (!text) continue;
        if (m.type === 'assistant') { if (String(text).trim() !== 'NO_REPLY') before = String(text); continue; }
        const rawMs = m.ms == null || m.ms === '' ? NaN : Number(m.ms);
        out.push({
          ms: rawMs,
          cli: 'opencode',
          sid: s.id,
          session: s.id,
          sourceEventId: String(m.id ?? ''),
          cwd: s.directory,
          before,
          msg: String(text),
        });
      }
    }
  } catch (e) {
    error = fail(dbPath, e);
  }
  try { db?.close(); }
  catch (e) {
    const closeError = fail(dbPath, e);
    if (!error) error = closeError;
  }
  if (error) throw error;
  return out;
}

function parseAgyCwd(workspaceUris) {
  const raw = String(workspaceUris ?? '').trim();
  if (!raw) return '';
  let uris = null;
  try { uris = JSON.parse(raw); }
  catch (e) { console.error(`bank: owner messages: agy workspace_uris: ${/** @type {Error} */ (e).message}`); }
  if (Array.isArray(uris)) {
    for (const u of uris) {
      if (typeof u !== 'string' || !u) continue;
      if (u.startsWith('file://')) {
        try { return decodeURI(u.slice('file://'.length)); }
        catch (e) { console.error(`bank: owner messages: agy uri ${u}: ${/** @type {Error} */ (e).message}`); return ''; }
      }
      return u;
    }
    return '';
  }
  const m = raw.match(/file:\/\/([^"\],]+)/);
  if (!m) return '';
  try { return decodeURI(m[1]); }
  catch (e) { console.error(`bank: owner messages: agy uri ${raw}: ${/** @type {Error} */ (e).message}`); return ''; }
}

function agyTranscriptFile(agyPath, id) {
  const logs = join(agyPath, 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = join(logs, name);
    try { statSync(file); return file; }
    catch (e) { if (!missing(e)) throw e; }
  }
  return '';
}

/**
 * @param {string} agyPath
 * @param {(cwd: string) => boolean} inGroup
 * @param {number} sinceMs
 * @param {Set<string>} [retrySids]
 * @param {(issue: { cli: string, sid: string, cwd: string, reason: string }) => void} [onIssue]
 */
function readAgyRows(agyPath, inGroup, sinceMs, retrySids = new Set(), onIssue = () => {}) {
  if (!agyPath) return [];
  const dbPath = join(agyPath, 'conversation_summaries.db');
  try { statSync(dbPath); }
  catch (e) {
    if (missing(e)) return [];
    throw fail(dbPath, e);
  }
  let db;
  const out = [];
  let error = null;
  try {
    db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath, { readOnly: true });
    const cols = new Set(db.prepare("pragma table_info('conversation_summaries')").all().map(r => r.name));
    const timeCols = ['last_user_input_time', 'last_modified_time'].filter(col => cols.has(col));
    const convs = db.prepare(`select conversation_id, workspace_uris${timeCols.length ? ', ' + timeCols.join(', ') : ''} from conversation_summaries where coalesce(parent_conversation_id,'')=''`).all();
    for (const c of convs) {
      const cwd = parseAgyCwd(c.workspace_uris);
      if (!cwd || !inGroup(cwd)) continue;
      const retried = retrySids.has(c.conversation_id);
      const times = timeCols.map(col => agyTimeMs(c[col])).filter(Number.isFinite);
      if (!retried && times.length && Math.max(...times) < sinceMs) continue;
      const file = agyTranscriptFile(agyPath, c.conversation_id);
      if (!file) {
        onIssue({ cli: 'agy', sid: c.conversation_id, cwd, reason: 'transcript not found' });
        continue;
      }
      let st;
      try { st = statSync(file); }
      catch (e) { throw new Error(`transcript ${file}: ${/** @type {Error} */ (e).message}`); }
      if (!retried && st.mtimeMs < sinceMs) continue;
      let before = '';
      for (const { rec, lineIndex } of readJsonl(file, reason => onIssue({ cli: 'agy', sid: c.conversation_id, cwd, reason }))) {
        const text = textOf(rec.content);
        if (rec.type === 'PLANNER_RESPONSE') { if (text && text.trim() !== 'NO_REPLY') before = text; continue; }
        if (rec.type !== 'USER_INPUT' || !text) continue;
        const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
        const sourceEventId = typeof rec.id === 'string' && rec.id
          ? rec.id
          : (typeof rec.event_id === 'string' && rec.event_id
            ? rec.event_id
            : (rec.step_index != null ? `step:${rec.step_index}` : `line:${lineIndex}`));
        out.push({
          ms: Date.parse(rec.created_at),
          cli: 'agy',
          sid: c.conversation_id,
          session: c.conversation_id,
          sourceEventId,
          cwd,
          before,
          msg: m ? m[1] : text,
        });
      }
    }
  } catch (e) {
    error = e instanceof OwnerMessagesError ? e : fail(dbPath, e);
  }
  try { db?.close(); }
  catch (e) {
    const closeError = fail(dbPath, e);
    if (!error) error = closeError;
  }
  if (error) throw error;
  return out;
}

/** @param {{ inGroup: (cwd: string) => boolean, sinceMs?: number, untilMs?: number, claudeRoots?: string[], opencodeDb?: string, agyDirPath?: string, home?: string, retry?: Array<{ cli: string, sid: string, cwd?: string, since?: string | number }>, onIssue?: (issue: { cli: string, sid: string, cwd: string, reason: string }) => void }} opts */
export function readOwnerMessages({ inGroup, sinceMs = 0, untilMs = Date.now() + 1, claudeRoots, opencodeDb, agyDirPath, home = HOME, retry = [], onIssue = () => {} } = /** @type {any} */ ({})) {
  const roots = claudeRoots ?? [claudeProjectsDir(), ...orcaProjectsDirs(home)];
  const db = opencodeDb ?? opencodeDbPath();
  const agy = agyDirPath ?? agyDir();
  const retryKeys = new Set();
  const retrySince = new Map();
  const retryClaude = new Set();
  const retryOpencode = new Set();
  const retryAgy = new Set();
  for (const r of Array.isArray(retry) ? retry : []) {
    if (!r || typeof r.cli !== 'string' || typeof r.sid !== 'string') continue;
    const key = `${r.cli}\0${r.sid}`;
    retryKeys.add(key);
    const parsedSince = typeof r.since === 'number' ? r.since : (typeof r.since === 'string' ? Date.parse(r.since) : NaN);
    const floor = Number.isFinite(parsedSince) ? parsedSince : null;
    if (!retrySince.has(key)) retrySince.set(key, floor);
    else {
      const prev = retrySince.get(key);
      if (prev === null || floor === null) retrySince.set(key, null);
      else retrySince.set(key, Math.min(prev, floor));
    }
    if (r.cli === 'claude') retryClaude.add(r.sid);
    else if (r.cli === 'opencode') retryOpencode.add(r.sid);
    else if (r.cli === 'agy') retryAgy.add(r.sid);
  }
  const rows = [
    ...readClaudeRows(roots, inGroup, sinceMs, retryClaude, onIssue),
    ...readOpencodeRows(db, inGroup, sinceMs, retryOpencode, onIssue),
    ...readAgyRows(agy, inGroup, sinceMs, retryAgy, onIssue),
  ];
  const inWindow = rows.filter(r => {
    const key = `${r.cli}\0${r.sid}`;
    if (!Number.isFinite(r.ms)) {
      return true;
    }
    if (r.ms > untilMs) return false;
    if (r.ms >= sinceMs) return true;
    if (!retryKeys.has(key)) return false;
    const floor = retrySince.get(key);
    return floor === null || floor === undefined ? true : r.ms >= floor;
  });
  return filterOwnerMessages(inWindow);
}
