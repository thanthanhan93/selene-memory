// Project entity: the one owner of the project-name format (work/<p>/, knowledge/<p>/, --project <p>) and of which projects exist.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { notesRoot } from './note.mjs';

/** @param {string} name */
export const isProjectName = name => /^\w[\w.-]*$/.test(name);

/** @param {string} d */
const dirs = d => { try { return readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };

/** @param {string} bank */
export const projectList = bank => [...new Set([...dirs(notesRoot(bank)), ...dirs(join(bank, 'work'))])]
  .filter(n => n !== 'global' && isProjectName(n)).sort();
