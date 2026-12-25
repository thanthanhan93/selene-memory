import { createHash } from 'node:crypto';
import { BANK } from '../../bin/infra/roots.mjs';
import { invalid } from './clip.mjs';
import { mask } from './mask.mjs';
import { dayOf, listBankFiles, readBankFile } from './bank-list.mjs';

const GUIDE_WHEN = /^- (When .*?),? read `([\w-]+\.md)` first/gm;

/** The "when to read" line the group guide gives each howto, by howto path. */
function howtoWhen(/** @type {string[]} */ groups) {
  /** @type {Map<string, string>} */
  const when = new Map();
  for (const g of groups) {
    let guide = '';
    try { guide = readBankFile(`groups/${g}/guide.md`).body; } catch { continue; }
    for (const m of guide.matchAll(GUIDE_WHEN)) when.set(`groups/${g}/howto/${m[2]}`, m[1].replace(/`/g, ''));
  }
  return when;
}

/** The list the Bank view draws: one small row per file, never a file body. `{ unchanged: true }` while the stats it came from did not move. */
export function files(/** @type {unknown} */ input) {
  const a = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const want = a.rev ?? '';
  if (typeof want !== 'string' || want.length > 64) throw invalid('files: bad rev');
  const list = listBankFiles();
  const rev = createHash('sha1').update(BANK).update(list.map(f => `${f.path}:${f.mtimeMs}:${f.size}`).join('\n')).digest('hex').slice(0, 16);
  if (want === rev) return { unchanged: true };
  const when = howtoWhen([...new Set(list.filter(f => f.kind === 'guide').map(f => f.group))]);
  return {
    rev,
    files: list.map(f => {
      const note = f.kind === 'knowledge' ? readBankFile(f.path).fm : {};
      return {
        path: f.path, kind: f.kind, group: f.group, repo: f.repo, name: f.name,
        summary: mask(f.kind === 'howto' ? when.get(f.path) ?? '' : typeof note.summary === 'string' ? note.summary : ''),
        date: dayOf(f.mtimeMs),
        dead: !!note.invalid_at,
      };
    }),
  };
}
