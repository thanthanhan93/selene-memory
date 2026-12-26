import { basename } from 'node:path';
import { BANK } from '../../bin/infra/roots.ts';
import { readGroups } from '../../bin/entity/group-memory.ts';

type GroupConfig = import('../../bin/entity/group-memory.ts').GroupConfig;

export const groupOfProject = (
  project: string,
  groups: Array<Partial<GroupConfig> & Pick<GroupConfig, 'name' | 'repos'>> = readGroups(BANK),
): string => groups.find(g => g.repos.some(r => basename(r) === project))?.name ?? '';
