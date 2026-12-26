// Search layers entity: the one owner of which bank files search indexes.
import { join } from 'node:path';
import { BANK } from '../infra/roots.mjs';
import { knowledgeFiles } from './note.mjs';

/** Files bank search indexes: knowledge notes, bank-relative.
 * @param {string} [bank] */
export function searchSources(bank = BANK) {
  return knowledgeFiles(bank).map(f => join('knowledge', f));
}
