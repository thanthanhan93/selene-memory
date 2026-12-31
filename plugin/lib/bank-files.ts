import { createHash } from 'node:crypto';
import { bankDir } from '../../bin/infra/roots.ts';
import { invalid } from './clip.ts';
import { mask } from './mask.ts';
import { dayOf, listBankFiles, readBankFile } from './bank-list.ts';
import type { BankFileRow, FilesResponse } from '../protocol.ts';

const GUIDE_WHEN = /^- (When .*?),? read `([\w-]+\.md)` first/gm;

function howtoWhen(groups: string[]): Map<string, string> {
  const when = new Map<string, string>();
  for (const g of groups) {
    let guide = '';
    try { guide = readBankFile(`groups/${g}/guide.md`).body; } catch { continue; }
    for (const m of guide.matchAll(GUIDE_WHEN)) when.set(`groups/${g}/howto/${m[2]}`, m[1].replace(/`/g, ''));
  }
  return when;
}

export function files(input: unknown): FilesResponse {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const want = a.rev ?? '';
  if (typeof want !== 'string' || want.length > 64) throw invalid('files: bad rev');
  const list = listBankFiles();
  const rev = createHash('sha1').update(bankDir()).update(list.map(f => `${f.path}:${f.mtimeMs}:${f.size}`).join('\n')).digest('hex').slice(0, 16);
  if (want === rev) return { unchanged: true };
  const when = howtoWhen([...new Set(list.filter(f => f.kind === 'guide').map(f => f.group))]);
  return {
    rev,
    files: list.map((f): BankFileRow => {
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
