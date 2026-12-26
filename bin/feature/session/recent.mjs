// Recent command: lists recent session logs across projects.
import { existsSync } from 'node:fs';
import { BANK, NO_BANK } from '../../infra/roots.mjs';
import { cap } from '../../infra/fs.mjs';
import { recentLines } from '../../entity/log-list.mjs';
import { usageError } from '../../infra/help.mjs';

/** @param {number} days */
function recent(days) {
  const { lines } = recentLines(days);
  console.log(cap([`recent (${days}d; newest open time first; local times; "open" = no closed: and not curated, age since last edit):`, ...(lines.length ? lines : ['no sessions logged'])].join('\n')));
}

/** @param {string[]} args */
export function recentMain(args) {
  const a = args.filter(Boolean), USAGE = 'usage: bank recent [--days N]';
  const i = a.indexOf('--days'), n = i >= 0 ? a[i + 1] : '2';
  const ok = a.length === (i >= 0 ? 2 : 0) && /^[1-9]\d*$/.test(n ?? '');
  if (!ok) { console.error(usageError('recent', USAGE)); return 2; }
  if (!existsSync(BANK)) { console.error(NO_BANK); return 2; }
  try { recent(Number(n)); } catch (e) { console.error(`bank: recent: ${/** @type {Error} */ (e).message}`); return 1; }
  return 0;
}
