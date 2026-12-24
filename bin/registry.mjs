export const ALIASES = {};

export const COMMANDS = [
  { name: 'context', summary: 'session context blocks', load: () => import('./cmd/context.mjs') },
  { name: 'group', summary: 'group inbox and lesson drop', load: () => import('./cmd/group.mjs') },
];
