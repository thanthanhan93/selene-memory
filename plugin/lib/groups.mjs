import { basename } from 'node:path';
import { BANK } from '../../bin/infra/roots.mjs';
import { readGroups } from '../../bin/entity/group-memory.mjs';

/** The group whose repo list holds a project (matched by repo folder name), or '' when the project belongs to none. Pass `groups` when the caller already read them. */
export const groupOfProject = (/** @type {string} */ project, groups = readGroups(BANK)) => groups.find(g => g.repos.some(r => basename(r) === project))?.name ?? '';
