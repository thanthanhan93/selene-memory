import { dayOf, describePath, locatePath, readBankFile } from './bank-list.ts';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../../bin/infra/roots.ts';
import { cfg } from '../../bin/infra/config.ts';
import { invalid, maskedClip } from './clip.ts';
import { mask } from './mask.ts';
import type { FileResponse } from '../protocol.ts';

export function file(input: unknown): FileResponse {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const d = describePath(a.path);
  if (!d) throw invalid('file: bad path');
  let full: string | null;
  try { full = locatePath(d.path); } catch { full = null; }
  if (!full) throw invalid('file: no such file');
  const { fm, body, text } = readBankFile(d.path);
  const isMd = d.path.endsWith('.md');
  const heading = isMd ? /^\s*# (.+)/.exec(body) : null;
  const clipped = maskedClip(isMd ? body.trim().replace(/^# .+\n?/, '') : body, cfg('plugin.text_max_bytes'));
  const raw = maskedClip(text, cfg('plugin.text_max_bytes'));
  return {
    path: d.path, kind: d.kind, group: d.group, repo: d.repo, name: d.name,
    format: d.path.endsWith('.jsonl') ? 'jsonl' : d.path.endsWith('.json') ? 'json' : 'md',
    title: heading ? mask(heading[1]) : '',
    summary: mask(typeof fm.summary === 'string' ? fm.summary : ''),
    invalidAt: typeof fm.invalid_at === 'string' || fm.invalid_at instanceof Date ? String(fm.invalid_at) : '',
    date: dayOf(statSync(join(bankDir(), d.path)).mtimeMs),
    body: clipped.text,
    truncated: clipped.truncated,
    raw: raw.text,
    rawTruncated: raw.truncated,
  };
}
