import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { mdsDeep } from '../infra/fs.mjs';
import { knowledgeFiles } from './note.mjs';

export const DOCS_DIR = 'docs';

/** Files bank search indexes: knowledge notes plus Markdown under bank docs/, bank-relative.
 * @param {string} [bank] */
export function searchSources(bank = BANK) {
  return [
    ...knowledgeFiles(bank).map(f => join('knowledge', f)),
    ...mdsDeep(join(bank, DOCS_DIR)).map(f => join(DOCS_DIR, f)),
  ];
}
