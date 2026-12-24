export const ALIASES = {};

export const COMMANDS = [
  { name: 'context', summary: 'session context blocks', load: () => import('./cmd/context.mjs') },
  { name: 'group', summary: 'group inbox and lesson drop', load: () => import('./cmd/group.mjs') },
  { name: 'check', summary: 'validate bank structure, notes, and guards', load: () => import('./cmd/check.mjs') },
  { name: 'search', summary: 'search knowledge notes and bank docs', load: () => import('./cmd/search.mjs') },
  { name: 'sync', summary: 'commit and push bank changes', load: () => import('./cmd/sync.mjs') },
];
