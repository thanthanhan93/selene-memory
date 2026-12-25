import { dayOf, describePath, readBankFile, rootOf } from './bank-list.mjs';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { BANK, inRoot } from '../../bin/infra/roots.mjs';
import { safePath } from '../../bin/infra/fs.mjs';
import { cfg } from '../../bin/infra/config.mjs';
import { invalid, maskedClip } from './clip.mjs';
import { mask } from './mask.mjs';

/** One file of `groups/` or `knowledge/`, read only, masked and clipped. Anything else, or a link that leaves its folder, is refused. */
export function file(/** @type {unknown} */ input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const d = describePath(a.path);
  if (!d) throw invalid('file: bad path');
  const top = d.path.split('/')[0];
  let full;
  try {
    full = safePath(rootOf(top), d.path.slice(top.length + 1));
    if (!full || !inRoot(rootOf(top), full) || !inRoot(BANK, full)) full = null;
  } catch { full = null; }
  if (!full) throw invalid('file: no such file');
  const { fm, body } = readBankFile(d.path);
  const isMd = d.path.endsWith('.md');
  const heading = isMd ? /^\s*# (.+)/.exec(body) : null;
  const clipped = maskedClip(isMd ? body.trim().replace(/^# .+\n?/, '') : body, cfg('plugin.text_max_bytes'));
  return {
    path: d.path, kind: d.kind, group: d.group, repo: d.repo, name: d.name,
    format: d.path.endsWith('.jsonl') ? 'jsonl' : d.path.endsWith('.json') ? 'json' : 'md',
    title: heading ? mask(heading[1]) : '',
    summary: mask(typeof fm.summary === 'string' ? fm.summary : ''),
    invalidAt: typeof fm.invalid_at === 'string' || fm.invalid_at instanceof Date ? String(fm.invalid_at) : '',
    date: dayOf(statSync(join(BANK, d.path)).mtimeMs),
    body: clipped.text,
    truncated: clipped.truncated,
  };
}
