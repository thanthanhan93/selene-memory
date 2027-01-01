// Learn cursor entity: the one owner of group-learn cursor files, message fingerprints and issue dedupe.
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeAtomic } from '../infra/fs.ts';
import { isRecord } from '../infra/util.ts';
import { cacheRoot, initCacheDir } from './cache.ts';
import { messageCopyKey } from './owner-messages.ts';

const MAX_SEEN = 5000;

const cursorPath = (name: string, bank: string) => join(cacheRoot(bank), 'group-learn', `${name}.json`);

export const messageFingerprint = (r: any) => createHash('sha256').update(messageCopyKey(r)).digest('hex').slice(0, 16);

export const legacyMessageFingerprint = (r: any) => {
  const idPart = typeof r?.sourceEventId === 'string' && r.sourceEventId
    ? r.sourceEventId
    : (typeof r?.sourceId === 'string' && r.sourceId ? r.sourceId : '');
  const input = idPart
    ? `${r.cli}\0${r.sid}\0${idPart}\0${r.ms}\0${r.msg}`
    : `${r.cli}\0${r.sid}\0${r.ms}\0${r.msg}`;
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
};

export function mergeSeen(existing: unknown[], added: unknown[]): string[] {
  const set = new Set<string>();
  for (const h of existing) if (typeof h === 'string' && h) { set.delete(h); set.add(h); }
  for (const h of added) if (typeof h === 'string' && h) { set.delete(h); set.add(h); }
  const out = [...set];
  return out.length > MAX_SEEN ? out.slice(-MAX_SEEN) : out;
}

export function dedupeIssues(list: unknown, fallbackSince?: string) {
  const seen = new Set<string>();
  const out: Array<{ cli: string; sid: string; cwd: string; reason: string; since?: string }> = [];
  for (const i of Array.isArray(list) ? list : []) {
    if (!i || typeof i.cli !== 'string' || typeof i.sid !== 'string') continue;
    const key = `${i.cli}\0${i.sid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: { cli: string; sid: string; cwd: string; reason: string; since?: string } = { cli: i.cli, sid: i.sid, cwd: typeof i.cwd === 'string' ? i.cwd : '', reason: String(i.reason ?? '') };
    const since = typeof i.since === 'string' && Number.isFinite(Date.parse(i.since)) ? i.since : fallbackSince;
    if (since) entry.since = since;
    out.push(entry);
  }
  return out;
}

export function attachPendingSince(issues: any[], prevPending: any[], resolvedSinceIso: string) {
  const prevMap = new Map<string, any>();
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

export function readCursor(name: string, bank: string) {
  const f = cursorPath(name, bank);
  if (!existsSync(f)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(f, 'utf8'));
    const j = isRecord(parsed) ? parsed : {};
    const t = Date.parse(String(j.lastRunAt ?? ''));
    if (!Number.isFinite(t)) {
      console.error(`bank: group learn: cursor ${f}: invalid lastRunAt`);
      return null;
    }
    const iso = new Date(t).toISOString();
    const rawTokens = isRecord(j.tokens) ? j.tokens : null;
    const tokens = rawTokens ? {
      input: Number(rawTokens.input) || 0,
      output: Number(rawTokens.output) || 0,
      thinking: Number(rawTokens.thinking) || 0,
      cacheRead: Number(rawTokens.cacheRead) || 0,
      total: Number(rawTokens.total) || 0,
    } : null;
    const runs = j.runs;
    return {
      lastRunAtMs: t,
      cost: Number(j.cost) || 0,
      tokens,
      runs: typeof runs === 'number' && Number.isInteger(runs) && runs >= 0 ? runs : 0,
      pending: dedupeIssues(j.pending, iso),
      seen: Array.isArray(j.seen) ? j.seen.filter((h: unknown): h is string => typeof h === 'string' && h !== '') : [],
    };
  } catch (e) {
    console.error(`bank: group learn: cursor ${f}: ${(e as Error).message}`);
    return null;
  }
}

export function writeCursor(name: string, bank: string, data: unknown) {
  initCacheDir(bank);
  writeAtomic(cursorPath(name, bank), JSON.stringify(data) + '\n');
}
