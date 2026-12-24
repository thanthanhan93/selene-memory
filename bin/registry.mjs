export const ALIASES = {
  'context-guard': 'context-check',
};

export const COMMANDS = [
  { name: 'context', summary: 'session context blocks', load: () => import('./cmd/context.mjs') },
  { name: 'group', summary: 'group inbox and lesson drop', load: () => import('./cmd/group.mjs') },
  { name: 'check', summary: 'validate bank structure, notes, and guards', load: () => import('./cmd/check.mjs') },
  { name: 'search', summary: 'search knowledge notes and bank docs', load: () => import('./cmd/search.mjs') },
  { name: 'sync', summary: 'commit and push bank changes', load: () => import('./cmd/sync.mjs') },
  { name: 'backlog', summary: 'list, create, claim, and update backlog items', load: () => import('./cmd/backlog.mjs') },
  { name: 'ledger', summary: 'query or append action ledger entries', load: () => import('./cmd/ledger.mjs') },
  { name: 'ledger-hook', summary: 'record dispatch and outcome events in the ledger', load: () => import('./cmd/ledger-hook.mjs') },
  { name: 'role-register', summary: 'register an agent terminal role', load: () => import('./cmd/role-register.mjs') },
  { name: 'git-guard', summary: 'guard git commands against bank rules', load: () => import('./cmd/git-guard.mjs') },
  { name: 'agent-isolation', summary: 'enforce agent worktree isolation', load: () => import('./cmd/agent-isolation.mjs') },
  { name: 'log-close', summary: 'stamp a session log closed', load: () => import('./cmd/log-close.mjs') },
  { name: 'recent', summary: 'session timeline across projects', load: () => import('./cmd/recent.mjs') },
  { name: 'context-check', summary: 'warn when session context passes its limit', load: () => import('./cmd/context-check.mjs') },
  { name: 'guard', summary: 'run and inspect guards', load: () => import('./cmd/guard.mjs') },
  { name: 'setup', summary: 'wire CLI links, hooks, plugin and pstack', load: () => import('./cmd/setup.mjs') },
  { name: 'uninstall', summary: 'remove links, hooks and plugin from setup', load: () => import('./cmd/uninstall.mjs') },
];
