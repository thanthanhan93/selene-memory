// Owner messages entity: the one owner of reading owner messages from the Claude, opencode and agy stores.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homeDir } from '../infra/roots.ts';
import { cfg } from '../infra/config.ts';
import { opencodeDbPath } from '../infra/opencode-db.ts';
import { orcaAgySessionsDir, orcaClaudeProfilesDir } from './bot.ts';

const claudeProjectsDir = () => join(cfg('paths.claude_config_dir') || join(homeDir(), '.claude'), 'projects');
const agyDir = () => cfg('paths.agy_dir') || join(homeDir(), '.gemini', 'antigravity-cli');

const HARD_SYSTEM = /^\s*(?:<(?:task-notification|command-name|command-message|command-args|local-command-caveat|local-command-stdout|local-command-stderr|system-reminder|bash-input|bash-stdout|bash-stderr)(?:\s|>|\/)|This session is being continued from a previous conversation|Please carry out this task from my Orca coordinator|Chỉ dựa vào những gì bạn biết từ cuộc chat, trả về đúng một object JSON|bank=\S*\s+repo=|Base directory for this skill:|## First run\b|\[(?:Request from bot|Orca rules update:|Orca sent this automation run|Conversation context carried over|Agent mail\.|Request interrupted by user|Since your last message)|You have \d+ orchestration|You are working inside Orca, a multi-agent IDE|You are the dispatcher\b|You are responding in the shared group\b|Generate a short git branch name|─+ ?From:|From: (?:ORCA_|TERM_)|TASK_ID(?:\s*[:=]|\s*$)|Dispatch ID(?:\s*[:=]|\s*$)|worker_done(?:\s+id\s*=|\s*[:=]|\s*$)|spawned by another session)/;

const MEMORY_LABEL = /^(?:Added|Removed|Changed|New|Deleted|Files|Notes):/;

const MACHINE_BLOCK = /^\s*\[(?:Orca:|Orca rules update:|Orca sent this automation run|Your SOUL\.md|Your MEMORY\.md|Your memory\/|The skills from your linked projects|You have no skills from linked projects|Agent mail\.|Request from bot|Conversation context carried over)/;
const OWNER_TAIL_BLOCK = /^\s*\[(?:Your SOUL\.md|Orca rules update:|The skills from your linked projects|You have no skills from linked projects)/;
const BLOCK_TO_END = /^\s*\[(?:Agent mail\.)/;

type ReadIssue = { cli: string; sid: string; cwd: string; reason: string; since?: string };
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function issueWithRetry(issue: ReadIssue, retry: RetryState): ReadIssue {
  return retry.retried && retry.floor !== null
    ? { ...issue, since: new Date(retry.floor).toISOString() }
    : issue;
}

function canonicalPath(p: string) {
  if (!p) return '';
  try { return realpathSync(p); }
  catch { return p; }
}

type RetryState = { retried: boolean; floor: number | null };
type RetryFloors = Map<string, number | null>;

function retryFor(retryFloors: RetryFloors, cli: string, ids: string[]): RetryState {
  let retried = false;
  let floor: number | null | undefined;
  for (const key of retryKeys(cli, ids)) {
    if (!retryFloors.has(key)) continue;
    retried = true;
    const f = retryFloors.get(key) ?? null;
    if (floor === undefined) floor = f;
    else if (floor === null || f === null) floor = null;
    else floor = Math.min(floor, f);
  }
  return { retried, floor: floor === undefined ? null : floor };
}

function* retryKeys(cli: string, ids: string[]) {
  for (const id of ids) {
    let path = id;
    for (;;) {
      yield `${cli}\0${path}`;
      const cut = path.lastIndexOf('/');
      if (cut <= 0) break;
      path = path.slice(0, cut);
    }
  }
}

function recordRetryFloor(out: RetryFloors, key: string, floor: number | null) {
  if (!out.has(key)) out.set(key, floor);
  else {
    const prev = out.get(key);
    out.set(key, prev === null || prev === undefined || floor === null ? null : Math.min(prev, floor));
  }
}

function retryFloorMap(retry: unknown): RetryFloors {
  const out: RetryFloors = new Map();
  for (const r of Array.isArray(retry) ? retry : []) {
    if (!r || typeof r.cli !== 'string' || typeof r.sid !== 'string') continue;
    const parsed = typeof r.since === 'number' ? r.since : (typeof r.since === 'string' ? Date.parse(r.since) : NaN);
    const floor = Number.isFinite(parsed) ? parsed : null;
    const canonical = canonicalPath(r.sid);
    recordRetryFloor(out, `${r.cli}\0${canonical}`, floor);
    if (r.sid !== canonical) recordRetryFloor(out, `${r.cli}\0${r.sid}`, floor);
  }
  return out;
}

export function messageCopyKey(r: any): string {
  const ms = Number(r?.ms);
  const timed = (typeof r?.at === 'string' && r.at !== '') || (r?.at === undefined && Number.isFinite(ms) && ms > 0);
  if (timed) return `t\0${r.cli}\0${Number.isFinite(ms) ? ms : r.at}\0${r.msg}`;
  const id = typeof r?.sourceId === 'string' && r.sourceId
    ? r.sourceId
    : `${r?.sid ?? ''}\0${typeof r?.sourceEventId === 'string' ? r.sourceEventId : ''}`;
  return `u\0${r?.cli}\0${id}\0${r?.msg}`;
}

function nextBlockIndex(lines: string[], start: number) {
  for (let j = start + 1; j < lines.length; j++) if (MACHINE_BLOCK.test(lines[j])) return j;
  return lines.length;
}

const MARKDOWN_BODY = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```)/;

function paragraphStarts(lines: string[], start: number, end: number) {
  const starts: number[] = [];
  for (let j = start + 1; j < end; j++) {
    if (!lines[j].trim()) continue;
    if (j === start + 1 || !lines[j - 1].trim()) starts.push(j);
  }
  return starts;
}

const HEADING_ONLY = /^\s*#{1,6}\s/;

function paragraphEnd(lines: string[], start: number, end: number) {
  let i = start;
  while (i < end && lines[i].trim()) i++;
  return i;
}

function isHeadingOnlyParagraph(lines: string[], start: number, end: number) {
  const pEnd = paragraphEnd(lines, start, end);
  if (pEnd <= start) return false;
  for (let i = start; i < pEnd; i++) {
    if (!HEADING_ONLY.test(lines[i])) return false;
  }
  return true;
}

function isProseListIntro(lines: string[], start: number, end: number) {
  if (MARKDOWN_BODY.test(lines[start])) return false;
  const pEnd = paragraphEnd(lines, start, end);
  return pEnd > start && lines[pEnd - 1].trim().endsWith(':');
}

function ownerTailStart(lines: string[], start: number, end: number) {
  const starts = paragraphStarts(lines, start, end);
  if (starts.length < 2) return -1;
  if (isHeadingOnlyParagraph(lines, starts[0], end)) {
    let i = 0;
    let sawMarkdownBody = false;
    let sawProse = false;
    while (i < starts.length) {
      if (isHeadingOnlyParagraph(lines, starts[i], end)) {
        i += 1;
        sawMarkdownBody = false;
        sawProse = false;
        continue;
      }
      if (MARKDOWN_BODY.test(lines[starts[i]])) {
        i += 1;
        sawMarkdownBody = true;
        continue;
      }
      if (sawProse && isProseListIntro(lines, starts[i], end) && i + 1 < starts.length && MARKDOWN_BODY.test(lines[starts[i + 1]]) && !isHeadingOnlyParagraph(lines, starts[i + 1], end)) {
        return starts[i];
      }
      if (sawMarkdownBody) return starts[i];
      sawProse = true;
      i += 1;
    }
    return -1;
  }
  if (HEADING_ONLY.test(lines[starts[0]])) return starts[1];
  let i = 1;
  while (i < starts.length && MARKDOWN_BODY.test(lines[starts[i]])) i += 1;
  return i < starts.length ? starts[i] : -1;
}

function fenceEnd(lines: string[], start: number) {
  if (lines[start].trim() !== '<<<') return -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '>>>') return i;
  }
  return -1;
}

function orcaNoteEnd(lines: string[], start: number) {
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

function stripOrcaBlocks(text: string) {
  const lines = text.split('\n');
  const out: string[] = [];
  let machine = true;
  let memory = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) {
      if (!machine) out.push(lines[i]);
      continue;
    }
    if (OWNER_TAIL_BLOCK.test(t)) {
      const end = nextBlockIndex(lines, i);
      const ownerStart = end === lines.length ? ownerTailStart(lines, i, end) : -1;
      i = (ownerStart >= 0 ? ownerStart : end) - 1;
      machine = true;
      memory = false;
      continue;
    }
    if (BLOCK_TO_END.test(t)) {
      i = nextBlockIndex(lines, i) - 1;
      machine = true;
      memory = false;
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
    if (t.endsWith(']') && (t.startsWith('[Your MEMORY.md') || t.startsWith('[Your memory/'))) {
      memory = true;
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

function commandText(text: string) {
  if (!/^\s*<command-(?:name|message|args)\b/.test(text)) return null;
  const m = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
  return m ? m[1].trim() : '';
}

function ownWords(text: unknown) {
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

function classifyProvenance(row: any, cleanedMsg: string) {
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

function filterOwnerMessages(rows: unknown) {
  const list: any[] = [];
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
  const seenSourceIds = new Set<string>();
  const seenCopies = new Set<string>();
  const kept: any[] = [];
  for (const r of list) {
    if (seenSourceIds.has(r.sourceId)) continue;
    const copyKey = messageCopyKey(r);
    if (seenCopies.has(copyKey)) continue;
    seenSourceIds.add(r.sourceId);
    seenCopies.add(copyKey);
    const ms0 = Number(r.ms);
    const hasTime = Number.isFinite(ms0) && ms0 > 0;
    const ms = hasTime ? ms0 : 0;
    const at = hasTime ? new Date(ms).toISOString() : null;
    kept.push({ ...r, ms, at, d: at ? at.slice(0, 16) : '' });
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
    ...(Array.isArray(r.legacySids) && r.legacySids.length ? { legacySids: r.legacySids } : {}),
    sourceId: r.sourceId,
    sourceEventId: r.sourceEventId,
    session: r.session,
    provenance: r.provenance,
    provenanceReason: r.provenanceReason,
    at: r.at,
  }));
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
}

const missing = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

function agyTimeMs(value: unknown) {
  if (typeof value !== 'string') return NaN;
  const s = value.trim();
  if (!s) return NaN;
  const ms = Date.parse(s.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : NaN;
}

function readJsonl(file: string, onLineIssue: (reason: string) => void = () => {}) {
  const raw = readFileSync(file, 'utf8');
  const out: Array<{ rec: any; lineIndex: number }> = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); }
    catch (e) { onLineIssue(`line ${i + 1}: ${(e as Error).message}`); continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { onLineIssue(`line ${i + 1}: malformed JSONL record`); continue; }
    out.push({ rec: o, lineIndex: i + 1 });
  }
  return out;
}

function orcaProjectsDirs(home: string, onIssue: (issue: ReadIssue) => void) {
  const base = canonicalPath(orcaClaudeProfilesDir(home));
  let names;
  try { names = readdirSync(base); }
  catch (e) {
    if (missing(e)) return [];
    onIssue({ cli: 'claude', sid: base, cwd: '', reason: errorText(e) });
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const d = join(base, n, 'home', 'projects');
    let st;
    try { st = statSync(d); }
    catch (e) {
      if (missing(e)) continue;
      onIssue({ cli: 'claude', sid: canonicalPath(d), cwd: '', reason: errorText(e) });
      continue;
    }
    if (st.isDirectory()) out.push(d);
  }
  return out;
}

function orcaAgyDirs(home: string, onIssue: (issue: ReadIssue) => void) {
  const base = canonicalPath(orcaAgySessionsDir(home));
  let names;
  try { names = readdirSync(base); }
  catch (e) {
    if (missing(e)) return [];
    onIssue({ cli: 'agy', sid: base, cwd: '', reason: errorText(e) });
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const d = join(base, n);
    let st;
    try { st = statSync(d); }
    catch (e) {
      if (missing(e)) continue;
      onIssue({ cli: 'agy', sid: canonicalPath(d), cwd: '', reason: errorText(e) });
      continue;
    }
    if (st.isDirectory()) out.push(d);
  }
  return out;
}

function claudeMeta(r: any, originKind?: string) {
  const kind = originKind ?? (typeof r.origin?.kind === 'string' ? r.origin.kind : undefined);
  return {
    ...(typeof r.promptSource === 'string' ? { promptSource: r.promptSource } : {}),
    ...(typeof r.turnOrigin === 'string' ? { turnOrigin: r.turnOrigin } : {}),
    ...(typeof r.entrypoint === 'string' ? { entrypoint: r.entrypoint } : {}),
    ...(typeof kind === 'string' && kind ? { originKind: kind } : {}),
  };
}

function readClaudeFile(file: string, inGroup: (cwd: string) => boolean, sinceMs: number, retry: RetryState, onIssue: (issue: ReadIssue) => void, legacySids: string[] = []) {
  let st;
  try { st = statSync(file); }
  catch (e) {
    if (missing(e)) return [];
    onIssue(issueWithRetry({ cli: 'claude', sid: file, cwd: '', reason: errorText(e) }, retry));
    return [];
  }
  if (!st.isFile() || (!retry.retried && st.mtimeMs < sinceMs)) return [];
  const lineIssues: string[] = [];
  let entries;
  try { entries = readJsonl(file, reason => lineIssues.push(reason)); }
  catch (e) {
    onIssue(issueWithRetry({ cli: 'claude', sid: file, cwd: '', reason: errorText(e) }, retry));
    return [];
  }
  const cwd = entries.find(e => typeof e.rec.cwd === 'string')?.rec?.cwd || '';
  if (!cwd || !inGroup(cwd)) return [];
  for (const reason of lineIssues) onIssue(issueWithRetry({ cli: 'claude', sid: file, cwd, reason }, retry));
  const userOwned = new Set<string>();
  for (const { rec: r } of entries) {
    if (r.type !== 'user' || r.isSidechain === true || r.isMeta === true) continue;
    const own = ownWords(textOf(r.message?.content));
    if (own && !HARD_SYSTEM.test(own)) userOwned.add(own);
  }
  const out: any[] = [];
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
      out.push({ ms: Date.parse(r.timestamp), cli: 'claude', sid: file, legacySids, session, sourceEventId, cwd, before, msg: text, ...claudeMeta(r, a.origin?.kind), retried: retry.retried, retryFloor: retry.floor });
      continue;
    }
    const text = textOf(r.message?.content);
    if (!text) continue;
    if (r.type === 'assistant') { if (text.trim() !== 'NO_REPLY') before = text; continue; }
    if (r.type !== 'user') continue;
    out.push({ ms: Date.parse(r.timestamp), cli: 'claude', sid: file, legacySids, session, sourceEventId, cwd, before, msg: text, ...claudeMeta(r), retried: retry.retried, retryFloor: retry.floor });
  }
  return out;
}

function addAlias(map: Map<string, Set<string>>, canonical: string, alias: string) {
  let set = map.get(canonical);
  if (!set) { set = new Set(); map.set(canonical, set); }
  set.add(alias);
}

function readClaudeRows(roots: string[], inGroup: (cwd: string) => boolean, sinceMs: number, retryFloors: RetryFloors, onIssue: (issue: ReadIssue) => void) {
  const out: any[] = [];
  const rootAliases = new Map<string, Set<string>>();
  for (const root of roots || []) {
    const rootPath = canonicalPath(root);
    if (!rootPath) continue;
    addAlias(rootAliases, rootPath, root);
    addAlias(rootAliases, rootPath, rootPath);
  }
  const dirAliases = new Map<string, Set<string>>();
  const dirParents = new Map<string, Set<string>>();
  for (const [rootPath, rawRoots] of rootAliases) {
    let entries;
    try { entries = readdirSync(rootPath); }
    catch (e) {
      if (missing(e)) continue;
      onIssue(issueWithRetry({ cli: 'claude', sid: rootPath, cwd: '', reason: errorText(e) }, retryFor(retryFloors, 'claude', [...rawRoots])));
      continue;
    }
    for (const d of entries) {
      const dir = canonicalPath(join(rootPath, d));
      for (const rawRoot of rawRoots) {
        addAlias(dirAliases, dir, join(rawRoot, d));
        addAlias(dirParents, dir, rawRoot);
      }
      addAlias(dirAliases, dir, dir);
    }
  }
  const fileAliases = new Map<string, Set<string>>();
  const fileRetryIds = new Map<string, Set<string>>();
  for (const [dir, rawDirs] of dirAliases) {
    let files;
    try { files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort(); }
    catch (e) {
      if (missing(e)) continue;
      const parents = dirParents.get(dir) ?? new Set<string>();
      onIssue(issueWithRetry({ cli: 'claude', sid: dir, cwd: '', reason: errorText(e) }, retryFor(retryFloors, 'claude', [...rawDirs, ...parents])));
      continue;
    }
    const parents = dirParents.get(dir) ?? new Set<string>();
    for (const f of files) {
      const file = canonicalPath(join(dir, f));
      addAlias(fileRetryIds, file, file);
      for (const rawDir of rawDirs) {
        const aliasFile = join(rawDir, f);
        addAlias(fileAliases, file, aliasFile);
        addAlias(fileRetryIds, file, aliasFile);
        addAlias(fileRetryIds, file, rawDir);
      }
      for (const p of parents) addAlias(fileRetryIds, file, p);
    }
  }
  for (const [file, retryIds] of fileRetryIds) {
    const legacySids = [...(fileAliases.get(file) ?? [])].filter(s => s !== file);
    out.push(...readClaudeFile(file, inGroup, sinceMs, retryFor(retryFloors, 'claude', [...retryIds]), onIssue, legacySids));
  }
  return out;
}

function hasSessionParts(db: any) {
  try { return Boolean(db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'session_part'").get()); }
  catch { return false; }
}

function assistantPartsText(partStmt: any, messageId: string, onPartIssue: (reason: string) => void) {
  const rows = partStmt.all(String(messageId));
  const texts: string[] = [];
  for (const row of rows) {
    let d;
    try { d = JSON.parse(row.data); }
    catch (e) { onPartIssue(`part parse failed: ${errorText(e)}`); continue; }
    if (typeof d?.text === 'string' && d.text) texts.push(d.text);
  }
  return texts.join('\n');
}

function readOpencodeRows(dbPath: string, inGroup: (cwd: string) => boolean, sinceMs: number, retryFloors: RetryFloors, onIssue: (issue: ReadIssue) => void) {
  if (!dbPath) return [];
  try { statSync(dbPath); }
  catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  let db: any;
  const out: any[] = [];
  let error: any = null;
  try {
    db = new ((process.getBuiltinModule('node:sqlite') as any).DatabaseSync)(dbPath, { readOnly: true });
    const storeRetry = retryFor(retryFloors, 'opencode', [dbPath]);
    const effectiveSince = storeRetry.retried ? (storeRetry.floor ?? 0) : sinceMs;
    const sessions = db.prepare("select s.id, s.directory from session_v2 s where s.parent_id is null and exists (select 1 from session_message m where m.session_id = s.id and m.type in ('user','assistant') and m.time_created >= ?)").all(effectiveSince);
    const seenSids = new Set(sessions.map((s: any) => s.id));
    const sessionStmt = db.prepare('select id, directory from session_v2 where id = ? and parent_id is null');
    for (const key of retryFloors.keys()) {
      if (!key.startsWith('opencode\0')) continue;
      const rid = key.slice('opencode\0'.length);
      if (seenSids.has(rid)) continue;
      const row = sessionStmt.get(rid);
      if (row) { sessions.push(row); seenSids.add(rid); }
    }
    const partStmt = hasSessionParts(db) ? db.prepare("select data from session_part where message_id = ? and type = 'text' order by ordinal") : null;
    for (const s of sessions) {
      if (!s.directory || !inGroup(s.directory)) continue;
      const retry = retryFor(retryFloors, 'opencode', [s.id, dbPath]);
      const msgs = db.prepare("select id, type, time_created as ms, data from session_message where session_id = ? and type in ('user','assistant') order by time_created, id").all(s.id);
      let before = '';
      for (const m of msgs) {
        let j;
        try { j = JSON.parse(m.data); }
        catch (e) { onIssue(issueWithRetry({ cli: 'opencode', sid: s.id, cwd: s.directory, reason: `message parse failed: ${errorText(e)}` }, retry)); continue; }
        let text = j?.text ?? textOf(j?.content);
        if (!text && m.type === 'assistant' && partStmt) {
          text = assistantPartsText(partStmt, m.id, reason => onIssue(issueWithRetry({ cli: 'opencode', sid: s.id, cwd: s.directory, reason }, retry)));
        }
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
          retried: retry.retried,
          retryFloor: retry.floor,
        });
      }
    }
  } catch (e) {
    error = e;
  }
  try { db?.close(); }
  catch (e) {
    if (!error) error = e;
  }
  if (error) throw error;
  return out;
}

function parseAgyCwd(workspaceUris: unknown) {
  const raw = String(workspaceUris ?? '').trim();
  if (!raw) return '';
  let uris = null;
  try { uris = JSON.parse(raw); }
  catch (e) { console.error(`bank: owner messages: agy workspace_uris: ${(e as Error).message}`); }
  if (Array.isArray(uris)) {
    for (const u of uris) {
      if (typeof u !== 'string' || !u) continue;
      if (u.startsWith('file://')) {
        try { return decodeURI(u.slice('file://'.length)); }
        catch (e) { console.error(`bank: owner messages: agy uri ${u}: ${(e as Error).message}`); return ''; }
      }
      return u;
    }
    return '';
  }
  const m = raw.match(/file:\/\/([^"\],]+)/);
  if (!m) return '';
  try { return decodeURI(m[1]); }
  catch (e) { console.error(`bank: owner messages: agy uri ${raw}: ${(e as Error).message}`); return ''; }
}

function agyTranscriptFile(agyPath: string, id: string) {
  const logs = join(agyPath, 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = join(logs, name);
    try { statSync(file); return file; }
    catch (e) { if (!missing(e)) throw e; }
  }
  return '';
}

function readAgyConversation({ agyPath, conv, cwd, timeCols, sinceMs, retry, onIssue }: {
  agyPath: string;
  conv: any;
  cwd: string;
  timeCols: string[];
  sinceMs: number;
  retry: RetryState;
  onIssue: (issue: ReadIssue) => void;
}) {
  const conversationId = conv.conversation_id;
  const rows: any[] = [];
  const effectiveSince = retry.retried ? (retry.floor ?? 0) : sinceMs;
  const times = timeCols.map(col => agyTimeMs(conv[col])).filter(Number.isFinite);
  if (!retry.retried && times.length && Math.max(...times) < effectiveSince) return rows;
  const file = agyTranscriptFile(agyPath, conversationId);
  if (!file) {
    onIssue(issueWithRetry({ cli: 'agy', sid: conversationId, cwd, reason: 'transcript not found' }, retry));
    return rows;
  }
  if (!retry.retried && statSync(file).mtimeMs < effectiveSince) return rows;
  const entries = readJsonl(file, reason => onIssue(issueWithRetry({ cli: 'agy', sid: conversationId, cwd, reason }, retry)));
  let before = '';
  for (const { rec, lineIndex } of entries) {
    const text = textOf(rec.content);
    if (rec.type === 'PLANNER_RESPONSE') { if (text && text.trim() !== 'NO_REPLY') before = text; continue; }
    if (rec.type !== 'USER_INPUT' || !text) continue;
    const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
    const sourceEventId = typeof rec.id === 'string' && rec.id
      ? rec.id
      : (typeof rec.event_id === 'string' && rec.event_id
        ? rec.event_id
        : (rec.step_index != null ? `step:${rec.step_index}` : `line:${lineIndex}`));
    rows.push({
      ms: Date.parse(rec.created_at),
      cli: 'agy',
      sid: conversationId,
      session: conversationId,
      sourceEventId,
      cwd,
      before,
      msg: m ? m[1] : text,
      retried: retry.retried,
      retryFloor: retry.floor,
    });
  }
  return rows;
}

function readAgyRows(agyPath: string, agyAliases: string[], inGroup: (cwd: string) => boolean, sinceMs: number, retryFloors: RetryFloors, onIssue: (issue: ReadIssue) => void) {
  if (!agyPath) return [];
  const dbPath = join(agyPath, 'conversation_summaries.db');
  try { statSync(dbPath); }
  catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  let db: any;
  const out: any[] = [];
  let error: any = null;
  try {
    db = new ((process.getBuiltinModule('node:sqlite') as any).DatabaseSync)(dbPath, { readOnly: true });
    const cols = new Set(db.prepare("pragma table_info('conversation_summaries')").all().map((r: any) => r.name));
    const timeCols = ['last_user_input_time', 'last_modified_time'].filter(col => cols.has(col));
    const convs = db.prepare(`select conversation_id, workspace_uris${timeCols.length ? ', ' + timeCols.join(', ') : ''} from conversation_summaries where coalesce(parent_conversation_id,'')=''`).all();
    for (const c of convs) {
      const cwd = parseAgyCwd(c.workspace_uris);
      if (!cwd || !inGroup(cwd)) continue;
      const retry = retryFor(retryFloors, 'agy', [c.conversation_id, agyPath, ...agyAliases]);
      try {
        out.push(...readAgyConversation({ agyPath, conv: c, cwd, timeCols, sinceMs, retry, onIssue }));
      } catch (e) {
        onIssue(issueWithRetry({ cli: 'agy', sid: c.conversation_id, cwd, reason: errorText(e) }, retry));
      }
    }
  } catch (e) {
    error = e;
  }
  try { db?.close(); }
  catch (e) {
    if (!error) error = e;
  }
  if (error) throw error;
  return out;
}

export function readOwnerMessages({ inGroup, sinceMs = 0, untilMs = Date.now() + 1, claudeRoots, opencodeDb, agyDirPath, agyDirPaths, home = homeDir(), retry = [], onIssue = () => {} }: {
  inGroup: (cwd: string) => boolean;
  sinceMs?: number;
  untilMs?: number;
  claudeRoots?: string[];
  opencodeDb?: string;
  agyDirPath?: string;
  agyDirPaths?: string[];
  home?: string;
  retry?: Array<{ cli: string; sid: string; cwd?: string; since?: string | number }>;
  onIssue?: (issue: ReadIssue) => void;
} = {} as any) {
  const roots = claudeRoots ?? [claudeProjectsDir(), ...orcaProjectsDirs(home, onIssue)];
  const db = canonicalPath(opencodeDb ?? opencodeDbPath());
  const rawAgyDirs = agyDirPaths ?? (agyDirPath ? [agyDirPath] : [agyDir(), ...orcaAgyDirs(home, onIssue)]);
  const agyDirAliases = new Map<string, Set<string>>();
  for (const rawDir of rawAgyDirs) {
    const canonical = canonicalPath(rawDir);
    if (!canonical) continue;
    addAlias(agyDirAliases, canonical, rawDir);
    addAlias(agyDirAliases, canonical, canonical);
  }
  const retryFloors = retryFloorMap(retry);
  const rows: any[] = [];
  rows.push(...readClaudeRows(roots, inGroup, sinceMs, retryFloors, onIssue));
  try { rows.push(...readOpencodeRows(db, inGroup, sinceMs, retryFloors, onIssue)); }
  catch (e) { onIssue(issueWithRetry({ cli: 'opencode', sid: db, cwd: '', reason: errorText(e) }, retryFor(retryFloors, 'opencode', [db]))); }
  for (const [dir, aliases] of agyDirAliases) {
    const aliasList = [...aliases];
    try { rows.push(...readAgyRows(dir, aliasList, inGroup, sinceMs, retryFloors, onIssue)); }
    catch (e) { onIssue(issueWithRetry({ cli: 'agy', sid: dir, cwd: '', reason: errorText(e) }, retryFor(retryFloors, 'agy', aliasList))); }
  }
  const inWindow = rows.filter(r => {
    if (!Number.isFinite(r.ms)) return true;
    if (r.ms > untilMs) return false;
    if (r.ms >= sinceMs) return true;
    if (!r.retried) return false;
    return r.retryFloor === null || r.retryFloor === undefined ? true : r.ms >= r.retryFloor;
  });
  return filterOwnerMessages(inWindow);
}
