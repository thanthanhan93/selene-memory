# Project map

Paths are repo-relative. `<bank>` is the data folder (`BANK` in `bin/infra/roots.ts`): `MEMORY_BANK`, else `~/.config/luna-bank/bank`, else `~/bank`.
How to write code: [coding standards](policies/coding-standards.md).
In a worktree run `node bin/bank.ts`; the installed `bank` runs the linked checkout.

## Start here by task

Run one test: `HOME=$(mktemp -d) MEMORY_BANK=$(mktemp -d) node --test <file>`. Full suite: `npm test`.

| task | read first | verify |
| --- | --- | --- |
| Add a CLI command or flag | `bin/registry.ts` (`COMMANDS`) | `bin/help.test.ts` |
| Backlog verbs, ticket close | `bin/feature/work/backlog.ts` | `bin/feature/work/backlog.test.ts` |
| Ledger rows, roles | `bin/feature/work/ledger-hook.ts` | `bin/feature/work/ledger-hook.test.ts` |
| Session context text | `bin/feature/session/context.ts` | `bin/feature/session/context.test.ts` |
| Hook or adapter wiring | `hooks/hooks.json` | `adapters/claude/hooks.test.ts` |
| Add or change a guard | `prompts/protocol/guard.md` | `node bin/bank.ts check` |
| Group learn | `bin/feature/group/learn.ts` | `bin/feature/group/learn.test.ts` |
| Group proposals, decide, report | `bin/feature/group/proposals.ts`, `bin/feature/group/report.ts` | `bin/feature/group/proposals.test.ts`, `bin/feature/group/report.test.ts` |
| Search, sync, check | `bin/feature/bank/` | the matching `bin/feature/bank/*.test.ts` |
| Setup, uninstall | `bin/feature/setup/setup.ts`, `bin/entity/agy-agents.ts` | `bin/feature/setup/setup.test.ts` |
| pstack playbook | `prompts/pstack/bank.md` | the check in [pstack standards](policies/pstack-integration-standards.md) |
| Orca plugin | `plugin/README.md` | `plugin/worker.test.ts` |
| Model, preset or role | `prompts/pstack/models.md` | `bin/agents.test.ts` |

## Change recipes

### Add a CLI command or flag
1. Add the entry to `COMMANDS` in `bin/registry.ts`.
2. Add `bin/cmd/<name>.ts`; the flow goes in one `bin/feature/` domain.
3. Update `bin/help.test.ts`; add the name to `BANK_SUBCOMMANDS` in `bin/prompt-refs.test.ts` only when docs or prompts mention it.
4. Verify: `bin/help.test.ts`, `bin/prompt-refs.test.ts`, `bin/layers.test.ts`.

### Add or change a role or model
`prompts/pstack/models.md` → `prompts/protocol/dispatch.md` → `ROLE_MODES` in `bin/entity/role-map.ts` → `.claude-plugin/plugin.json` → `bin/agents.test.ts`.

### Add or change a guard
`prompts/protocol/guard.md` → `guards/global/<id>/` with fixtures → `node bin/bank.ts check`.

## Mental model and main flows

A dependency-free Node CLI (`bank`) over a git-backed folder of files, fed by agent hooks from Claude Code, opencode and agy.
Behaviour is in `bin/`; the adapters and the Orca plugin are front ends to it.

- **Command:** `bin/bank.ts` → `COMMANDS[].load` (`bin/registry.ts`) → `bin/cmd/<name>.ts` `run` → `bin/feature/`.
- **Hook entry, per CLI:** Claude `hooks/hooks.json`; opencode `adapters/opencode/bank.js` (`hook*`, `watchTurns`); agy `adapters/agy/bank.ts` (`HANDLERS`). Each calls `bin/bank.ts` with Claude Code hook JSON.
- **Session start:** hook → `bank context …` → `contextMain` → `resolveSessionRole` (worker or main) → group blocks and protocol → stdout; also `backlog sync --bg`. [Spec](spec/memory/context.md)
- **Guard:** hook → `bank guard run <moment> --cli <cli>` → `dispatch` (`bin/feature/guard/guard-dispatch.ts`) → `readGuards` → `matchGuard` → `decide` (child process) → `composeReply`; `appendSignal` records it. [Spec](spec/memory/guards.md)
- **Ledger:** tool, subagent and stop hooks → `bank ledger-hook` → `processLedgerHook` → `appendAction` → `work/<p>/ledger/`. [Spec](spec/memory/ledger.md)
- **Bank sync:** session end (agy: every `Stop`) → `bank sync --bg` → `syncBank` → secret scan, commit, rebase, push. [Spec](spec/memory/knowledge.md#sync-shares-what-is-safe)
- **Ticket close:** `bank backlog sync` → `syncBacklog` → `gh` finds the merged PR → `closeItem` → `done/`. [Spec](spec/memory/kanban.md#a-ticket-closes-only-when-its-work-is-finished)
- **Group learn:** `bank group learn` → `runLearn` → `learnGroup` → `readOwnerMessages` → `scanMessages` → `sortDirectives` → `applyPoints` (propose-only: `proposeOnly: true`); writes evidence (`owner-evidence/`), `group-learn/events-state.json`, `group-learn/incidents.jsonl`, `group-learn/receipts/`, and `groups/learn/`; `bank group report` → `runReport` summarizes them; later `group decide` → `applyDecisionsBatch`. [Owner events](owner-events-contract.md), [Spec](spec/memory/learning.md)
- **Plugin:** `plugin/worker.ts` handlers → `plugin/lib/` → `bin/entity/`; a ticket move runs `bank backlog status`. [Spec](spec/plugin/README.md)

## Data and storage layout

What each store means and how they relate: [data model](spec/memory/data-model.md).

| store | holds | owner |
| --- | --- | --- |
| `<bank>/knowledge/<project>/*.md`, `overview.md` | facts notes | `bin/entity/note.ts` |
| `<bank>/work/<p>/backlog/` | `<id>.md`, `<id>.claim`, `done/<id>-<date>.md` | `bin/entity/backlog.ts` |
| `<bank>/work/<p>/ledger/<YYYY-MM>.jsonl` | action rows, append-only | `bin/entity/action-ledger.ts` |
| `<bank>/work/<p>/log/` | session logs (`bank handoff`, `bank recent`) | `bin/entity/log.ts`, `bin/entity/log-list.ts` |
| `<bank>/me.md`, `groups/<g>/` | `group.json`, `guide.md`, `howto/`, `inbox.jsonl`, `cases.jsonl` | `bin/entity/group-memory.ts` |
| `<bank>/groups/learn/<day>.jsonl` | proposals and decisions | `bin/entity/learn-proposals.ts`, `bin/entity/learn-decisions.ts` |
| `<bank>/.cache/` | rebuildable or local state: search db, sync cache, role map, guard signals and state, learn cursor, `owner-evidence/<16-hex>.json`, `group-learn/events-state.json`, `group-learn/incidents.jsonl`, `group-learn/receipts/<date>-<runId>.json`, `learn-index.json`, locks | `bin/entity/cache.ts` and the writing entity |
| `~/.config/luna-bank/` | `framework` and `bank` links, staged `plugin-source`, bot SOUL hashes | `bin/feature/setup/` |

`<p>` is the main checkout's folder name (`project()` in `bin/infra/git.ts`), so all worktrees of a repo share it.

## Invariants and gotchas

- Hooks run the code behind `~/.config/luna-bank/framework`, so an edit in the linked checkout is live at once.
- Changes to `hooks/hooks.json` and `prompts/agents/` (Claude Code reads a staged plugin copy; agy reads generated files in `~/.gemini/config/agents/`), model sheets, bot `SOUL.md`, agy hooks, and new skills or commands reach a machine only after `bank setup`. The plugin copy of `prompts/commands/` also stays old until then, although the linked skills are live.
- `bank setup` run from a worktree with the real HOME relinks the install's framework links to that worktree.
- A link or generated file added to `setup` (including `~/.gemini/config/agents/` generated by `bin/entity/agy-agents.ts`) needs its removal in `bin/feature/setup/uninstall.ts`; the pstack plugin and bot `SOUL.md` are kept on purpose.
- A hook added for one CLI does not reach the other two; the session context list is repeated in `hooks.json` and both adapters.
- `bank sync` commits every file in `<bank>` except secret hits and ignored paths; put local state under `.cache/` through `initCacheDir`.
- Guards fail open: a broken guard blocks nothing and is noted at most once per session; check the `errors` column of `bank guard list`.
- Prompt paths and report lines are parsed: `prompts/commands/lead/SKILL.md`, `/lead <id>`, `prompts/agents/<role>.md` (`roleFromSpec`, `parseLeadKickoff`), `VERDICT:`/`REVIEWED:` (`parseReportFields`). Renaming one drops role or review rows silently.
- `bank context` truncates the `glossary`, `protocol` and `rules` outputs, and Claude's subagent block, at 10000 chars or `context.slice_max_chars`, whichever is lower.
- `bank check` fails on a `prompts/protocol/*.md` file named in neither `prompts/group-protocol.md` nor `CLAUDE.md` (`backlog.md` excepted), and on a model name outside the `Models` table in role, pstack or dispatch prompts.
- The opencode session-handle file is written by `adapters/opencode/session-handle/tui.js` and read by both `adapters/opencode/bank.js` and `bin/entity/role-map.ts`, each with its own path code.
- A new file the plugin board reads must be added to `bankFingerprint` (`plugin/lib/rev.ts`), or the status bar and board do not refresh.
- `prompts/skills/utility/gemini-research/scripts/ask-gemini.mjs` is a symlink; edit `tools/ask-gemini/`.
- A test-only export needs an `EXPORT_ALLOWLIST` entry in `bin/layers.test.ts`.
- `bin/feature/group/schedule.ts` points to `prompts/learn/cron.md` (the old morning prompt was removed).
- Usage errors go through `usageError` (`bin/infra/help.ts`) and exit 2 (`bank context` exits 0, `sync --msg` without a path exits 1); a hook command that fails while handling its event exits 0, bad arguments still exit 2.
