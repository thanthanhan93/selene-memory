// Search layers entity: the one owner of which bank files search indexes.
import { join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { knowledgeFiles } from './note.ts';

/** Files bank search indexes: knowledge notes, bank-relative. */
export function searchSources(bank: string = bankDir()): string[] {
  return knowledgeFiles(bank).map(f => join('knowledge', f));
}
