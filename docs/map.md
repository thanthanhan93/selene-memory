# Project map

Paths are repo-relative. `<bank>` is the data folder (`BANK` in `bin/infra/roots.mjs`): `MEMORY_BANK`, else `~/.config/luna-bank/bank`, else `~/bank`.
How to write code: [coding standards](policies/coding-standards.md).
In a worktree run `node bin/bank.mjs`; the installed `bank` runs the linked checkout.

## Start here by task

Run one test: `HOME=$(mktemp -d) MEMORY_BANK=$(mktemp -d) node --test <file>`. Full suite: `npm test`.

| task | read first | verify |
| --- | --- | --- |
| Add a CLI command or flag | `bin/registry.mjs` (`COMMANDS`) | `bin/help.test.mjs` |
| Backlog verbs, ticket close | `bin/feature/work/backlog.mjs` | `bin/feature/work/backlog.test.mjs` |
| Ledger rows, roles | `bin/feature/work/ledger-hook.mjs` | `bin/feature/work/ledger-hook.test.mjs` |
| Session context text | `bin/feature/session/context.mjs` | `bin/feature/session/context.test.mjs` |
| Hook or adapter wiring | `hooks/hooks.json` | `adapters/claude/hooks.test.mjs` |
| Add or change a guard | `prompts/protocol/guard.md` | `node bin/bank.mjs check` |
| Group learn | `bin/feature/group/learn.mjs` | `bin/feature/group/learn.test.mjs` |
| Group proposals, decide, report | `bin/feature/group/proposals.mjs`, `bin/feature/group/report.mjs` | `bin/feature/group/proposals.test.mjs`, `bin/feature/group/report.test.mjs` |
| Search, sync, check | `bin/feature/bank/` | the matching `bin/feature/bank/*.test.mjs` |
| Setup, uninstall | `bin/feature/setup/setup.mjs` | `bin/feature/setup/setup.test.mjs` |
| pstack playbook | `prompts/pstack/bank.md` | the check in [pstack standards](policies/pstack-integration-standards.md) |
| Orca plugin | `plugin/README.md` | `plugin/worker.test.mjs` |
| Model, preset or role | `prompts/pstack/models.md` | `bin/agents.test.mjs` |

## Change recipes

### Add a CLI command or flag
1. Add the entry to `COMMANDS` in `bin/registry.mjs`.
2. Add `bin/cmd/<name>.mjs`; the flow goes in one `bin/feature/` domain.
3. Update `bin/help.test.mjs`; add the name to `BANK_SUBCOMMANDS` in `bin/prompt-refs.test.mjs` only when docs or prompts mention it.
4. Verify: `bin/help.test.mjs`, `bin/prompt-refs.test.mjs`, `bin/layers.test.mjs`.

### Add or change a role or model
`prompts/pstack/models.md` → `prompts/protocol/dispatch.md` → `ROLE_MODES` in `bin/entity/role-map.mjs` → `.claude-plugin/plugin.json` → `bin/agents.test.mjs`.

### Add or change a guard
`prompts/protocol/guard.md` → `guards/global/<id>/` with fixtures → `node bin/bank.mjs check`.

## Mental model and main flows

A dependency-free Node CLI (`bank`) over a git-backed folder of files, fed by agent hooks from Claude Code, opencode and agy.
Behaviour is in `bin/`; the adapters and the Orca plugin are front ends to it.

- **Command:** `bin/bank.mjs` → `COMMANDS[].load` (`bin/registry.mjs`) → `bin/cmd/<name>.mjs` `run` → `bin/feature/`.
- **Hook entry, per CLI:** Claude `hooks/hooks.json`; opencode `adapters/opencode/bank.js` (`hook*`, `watchTurns`); agy `adapters/agy/bank.mjs` (`HANDLERS`). Each calls `bin/bank.mjs` with Claude Code hook JSON.
- **Session start:** hook → `bank context …` → `contextMain` → `resolveSessionRole` (worker or main) → group blocks and protocol → stdout; also `backlog sync --bg`.
- **Guard:** hook → `bank guard run <moment> --cli <cli>` → `dispatch` (`bin/feature/guard/guard-dispatch.mjs`) → `readGuards` → `matchGuard` → `decide` (child process) → `composeReply`; `appendSignal` records it. [Spec](spec/memory/README.md#12-guards)
- **Ledger:** tool, subagent and stop hooks → `bank ledger-hook` → `processLedgerHook` → `appendAction` → `work/<p>/ledger/`. [Spec](spec/memory/README.md#5-ledger-roles-and-hooks)
- **Bank sync:** session end (agy: every `Stop`) → `bank sync --bg` → `syncBank` → secret scan, commit, rebase, push. [Spec](spec/memory/README.md#9-sync)
- **Ticket close:** `bank backlog sync` → `syncBacklog` → `gh` finds the merged PR → `closeItem` → `done/`. [Spec](spec/memory/README.md#4-backlog-sync)
- **Group learn:** `bank group learn` → `runLearn` → `learnGroup` → `readOwnerMessages` → `scanMessages` → `sortDirectives` → `applyPoints` (propose-only: `proposeOnly: true`); writes evidence (`owner-evidence/`), `group-learn/events-state.json`, `group-learn/incidents.jsonl`, `group-learn/receipts/`, and `groups/learn/`; `bank group report` → `runReport` summarizes them; later `group decide` → `applyDecisionsBatch`. [Owner events](owner-events-contract.md), [Spec](spec/memory/README.md#group-learn)
- **Plugin:** `plugin/worker.mjs` handlers → `plugin/lib/` → `bin/entity/`; a ticket move runs `bank backlog status`. [Spec](spec/plugin/README.md)

## Data and storage layout

| store | holds | owner |
| --- | --- | --- |
| `<bank>/knowledge/<project>/*.md`, `overview.md` | facts notes | `bin/entity/note.mjs` |
| `<bank>/work/<p>/backlog/` | `<id>.md`, `<id>.claim`, `done/<id>-<date>.md` | `bin/entity/backlog.mjs` |
| `<bank>/work/<p>/ledger/<YYYY-MM>.jsonl` | action rows, append-only | `bin/entity/action-ledger.mjs` |
| `<bank>/work/<p>/log/` | session logs | `bin/entity/log.mjs`, `bin/entity/log-list.mjs` |
| `<bank>/me.md`, `groups/<g>/` | `group.json`, `guide.md`, `howto/`, `inbox.jsonl`, `cases.jsonl` | `bin/entity/group-memory.mjs` |
| `<bank>/groups/learn/<day>.jsonl` | proposals and decisions | `bin/entity/learn-proposals.mjs`, `bin/entity/learn-decisions.mjs` |
| `<bank>/.cache/` | rebuildable or local state: search db, sync cache, role map, guard signals and state, learn cursor, `owner-evidence/<16-hex>.json`, `group-learn/events-state.json`, `group-learn/incidents.jsonl`, `group-learn/receipts/<date>-<runId>.json`, `.cache/learn-index.json`, locks | `bin/entity/cache.mjs` and the writing entity |
| `~/.config/luna-bank/` | `framework` and `bank` links, staged `plugin-source`, bot SOUL hashes | `bin/feature/setup/` |

`<p>` is the main checkout's folder name (`project()` in `bin/infra/git.mjs`), so all worktrees of a repo share it.

## Invariants and gotchas

- Hooks run the code behind `~/.config/luna-bank/framework`, so an edit in the linked checkout is live at once.
- Changes to `hooks/hooks.json` and `prompts/agents/` (Claude Code reads a staged plugin copy), model sheets, bot `SOUL.md`, agy hooks, and new skills or commands reach a machine only after `bank setup`. The plugin copy of `prompts/commands/` also stays old until then, although the linked skills are live.
- `bank setup` run from a worktree with the real HOME relinks the install's framework links to that worktree.
- A link or generated file added to `setup` needs its removal in `bin/feature/setup/uninstall.mjs`; the pstack plugin and bot `SOUL.md` are kept on purpose.
- A hook added for one CLI does not reach the other two; the session context list is repeated in `hooks.json` and both adapters.
- `bank sync` commits every file in `<bank>` except secret hits and ignored paths; put local state under `.cache/` through `initCacheDir`.
- Guards fail open: a broken guard blocks nothing and is noted at most once per session; check the `errors` column of `bank guard list`.
- Prompt paths and report lines are parsed: `prompts/commands/lead/SKILL.md`, `/lead <id>`, `prompts/agents/<role>.md` (`roleFromSpec`, `LEAD_KICKOFF_RE`), `VERDICT:`/`REVIEWED:` (`parseReportFields`). Renaming one drops role or review rows silently.
- `bank context` truncates the `glossary`, `protocol` and `rules` outputs, and Claude's subagent block, at 10000 chars or `context.slice_max_chars`, whichever is lower.
- `bank check` fails on a `prompts/protocol/*.md` file named in neither `prompts/group-protocol.md` nor `CLAUDE.md` (`backlog.md` excepted), and on a model name outside the `Models` table in role, pstack or dispatch prompts.
- The opencode session-handle file is written by `adapters/opencode/session-handle/tui.js` and read by both `adapters/opencode/bank.js` and `bin/entity/role-map.mjs`, each with its own path code.
- A new file the plugin board reads must be added to `bankFingerprint` (`plugin/lib/rev.mjs`), or the status bar and board do not refresh.
- `prompts/skills/utility/gemini-research/scripts/ask-gemini.mjs` is a symlink; edit `tools/ask-gemini/`.
- A test-only export needs an `EXPORT_ALLOWLIST` entry in `bin/layers.test.mjs`.
- `bin/feature/group/schedule.mjs` points to `prompts/learn/cron.md` (the old morning prompt was removed).
- Usage errors go through `usageError` (`bin/infra/help.mjs`) and exit 2 (`bank context` exits 0, `sync --msg` without a path exits 1); a hook command that fails while handling its event exits 0, bad arguments still exit 2.
