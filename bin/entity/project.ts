// Project entity: the one owner of the project-name format and of which projects exist.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { notesRoot } from './note.ts';

export const isProjectName = (name: string) => /^\w[\w.-]*$/.test(name);

const dirs = (d: string) => { try { return readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };

export const projectList = (bank: string) => [...new Set([...dirs(notesRoot(bank)), ...dirs(join(bank, 'work'))])]
  .filter(n => n !== 'global' && isProjectName(n)).sort();
