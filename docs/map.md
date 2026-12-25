# Project map

Paths are repo-relative. `<bank>` is the data folder (`BANK` in `bin/infra/roots.mjs`): `MEMORY_BANK`, else `~/.config/luna-bank/bank`, else `~/bank`.
How to write code: [coding standards](policies/coding-standards.md).

## Start here by task

Run one test file as `HOME=$(mktemp -d) MEMORY_BANK=$(mktemp -d) node --test <file>`.
In a worktree run `node bin/bank.mjs`; the installed `bank` runs the linked checkout.

| task | read first | verify |
| --- | --- | --- |
| Add a CLI command or flag | `bin/registry.mjs`, one `bin/cmd/` descriptor | `bin/help.test.mjs`, `bin/prompt-refs.test.mjs`, `bin/layers.test.mjs` |
| Backlog verbs or PR sync | `bin/feature/work/backlog.mjs`, `bin/feature/work/backlog-sync.mjs`, `bin/entity/backlog.mjs`; [spec](spec/memory/README.md#3-backlog-verbs), [sync](spec/memory/README.md#4-backlog-sync) | `bin/feature/work/backlog.test.mjs`, `bin/feature/work/backlog-sync.test.mjs` |
| Ledger rows, roles | `bin/feature/work/ledger-hook.mjs`, `bin/entity/action-ledger.mjs`, `bin/entity/role-map.mjs`; [spec](spec/memory/README.md#5-ledger-roles-and-hooks) | `bin/feature/work/ledger-hook.test.mjs`, `bin/entity/action-ledger.test.mjs` |
| Session context text | `bin/feature/session/context.mjs`, `bin/entity/group-memory.mjs`, `prompts/group-protocol.md` | `bin/feature/session/context.test.mjs` |
| Hook or adapter wiring | [hook standards](policies/hook-standards.md), `hooks/hooks.json`, `adapters/` | `adapters/claude/hooks.test.mjs`, `adapters/opencode/bank.test.mjs`, `adapters/agy/bank.test.mjs` |
| Add or change a guard | [guard format](../prompts/protocol/guard.md), `guards/global/` | `node bin/bank.mjs check` (runs fixtures), the guard's `*.test.mjs` |
| Group learn, proposals | `bin/feature/group/`, `bin/entity/learn-*.mjs`, `prompts/learn/`; [spec](spec/memory/README.md#group-learn) | `bin/feature/group/*.test.mjs`, `bin/entity/learn-*.test.mjs` |
| Search, sync, check | `bin/feature/bank/`; [search](spec/memory/README.md#8-search), [sync](spec/memory/README.md#9-sync), [check](spec/memory/README.md#10-check) | the matching `bin/feature/bank/*.test.mjs` |
| Setup, uninstall | `bin/feature/setup/setup.mjs` and `uninstall.mjs` (no spec section) | `bin/feature/setup/*.test.mjs` |
| Orca plugin | [plugin README](../plugin/README.md), [plugin spec](spec/plugin/README.md) | `plugin/*.test.mjs`; for sidebar speed `node tools/perf-bank.mjs` (benchmark on a temporary bank) |
| Model, preset or role | `prompts/pstack/models.md`, `prompts/protocol/dispatch.md`; a role also needs `ROLE_MODES` in `bin/entity/role-map.mjs`, `.claude-plugin/plugin.json`, `bin/agents.test.mjs` | `node bin/bank.mjs check`, `bin/agents.test.mjs` |
| pstack playbook | [pstack standards](policies/pstack-integration-standards.md), `prompts/pstack/bank.md` | the check in [pstack standards](policies/pstack-integration-standards.md) |

## Mental model and main flows

A dependency-free Node CLI (`bank`) over a git-backed folder of files, fed by agent hooks from Claude Code, opencode and agy.
Behaviour is in `bin/`; the adapters and the Orca plugin are front ends to it.

- **Command:** `bin/bank.mjs` → `COMMANDS[].load` (`bin/registry.mjs`) → `bin/cmd/<name>.mjs` `run` → `bin/feature/`.
- **Hook entry, per CLI:** Claude `hooks/hooks.json`; opencode `adapters/opencode/bank.js` (`hook*`, `watchTurns`); agy `adapters/agy/bank.mjs` (`HANDLERS`). Each calls `bin/bank.mjs` with Claude Code hook JSON.
- **Session start:** hook → `bank context …` → `contextMain` → `resolveSessionRole` (worker or main) → group blocks and protocol → stdout; also `backlog sync --bg`.
- **Guard:** hook → `bank guard run <moment> --cli <cli>` → `dispatch` (`guard-dispatch.mjs`) → `readGuards` → `matchGuard` → `decide` (child process) → `composeReply`; `appendSignal` records it.
- **Ledger:** tool, subagent and stop hooks → `bank ledger-hook` → `processLedgerHook` → `appendAction` → `work/<p>/ledger/`.
- **Bank sync:** session end (agy: every `Stop`) → `bank sync --bg` → `syncBank` → secret scan, commit, rebase, push.
- **Ticket close:** `bank backlog sync` → `syncBacklog` → `gh` finds the merged PR → `closeItem` → `done/`.
- **Group learn:** `bank group learn` → `runLearn` → `readOwnerMessages` → `scanMessages` → `sortDirectives` → `applyDirectives` → cases, `groups/learn/`, and guide and howto only with `autoApply`; later `group decide` → `applyDecisionsBatch`.
- **Plugin:** `plugin/worker.mjs` handlers → `plugin/lib/` → `bin/entity/`; a ticket move runs `bank backlog status`.

## Data and storage layout

| store | holds | owner |
| --- | --- | --- |
| `<bank>/knowledge/<project>/*.md`, `overview.md` | facts notes | `bin/entity/note.mjs` |
| `<bank>/work/<p>/backlog/` | `<id>.md`, `<id>.claim`, `done/<id>-<date>.md` | `bin/entity/backlog.mjs` |
| `<bank>/work/<p>/ledger/<YYYY-MM>.jsonl` | action rows, append-only | `bin/entity/action-ledger.mjs` |
| `<bank>/work/<p>/log/` | session logs | `bin/entity/log.mjs`, `log-list.mjs` |
| `<bank>/me.md`, `groups/<g>/` | `group.json`, `guide.md`, `howto/`, `inbox.jsonl`, `cases.jsonl` | `bin/entity/group-memory.mjs` |
| `<bank>/groups/learn/<day>.jsonl` | proposals and decisions | `bin/entity/learn-proposals.mjs`, `learn-decisions.mjs` |
| `<bank>/.cache/` | rebuildable or local state: search db, sync cache, role map, guard signals and state, learn cursor, locks | `bin/entity/cache.mjs` and the writing entity |
| `~/.config/luna-bank/` | `framework` and `bank` links, staged `plugin-source`, bot SOUL hashes | `bin/feature/setup/` |

`<p>` is the main checkout's folder name (`project()` in `bin/infra/git.mjs`), so all worktrees of a repo share it.

## Annotated directory tree

```text
bin/          cmd/, feature/{bank,group,guard,session,setup,work}/, entity/, infra/, testkit*
adapters/     claude (tests of hooks.json only), opencode plugin and session-handle TUI plugin, agy
hooks/        Claude Code hook wiring
.claude-plugin/  plugin manifest; lists the agent files
guards/       one folder per guard, read from the repo at each event
prompts/      text agents read: agents/ roles, commands/ slash skills, skills/ utility skills,
              protocol/ on-demand rules, global/ user CLAUDE.md, bots/, learn/, pstack/
plugin/       Orca plugin: worker.mjs, lib/ (worker), ui/ (classic scripts, load order in each .html)
config/       defaults.json: tunables and their env variable names
tools/        compare-poc-* and switch-check need an older checkout
docs/         see Docs map
```

## Entry points

`bin/bank.mjs` (CLI), `adapters/agy/bank.mjs`, `adapters/opencode/bank.js`, `adapters/opencode/session-handle/tui.js`, `plugin/worker.mjs`.
Command list: `bank --help --all`.

## Boundaries and conventions

- Layer and import rules: [coding standards](policies/coding-standards.md) "Imports & layering"; a test-only export needs an `EXPORT_ALLOWLIST` entry in `bin/layers.test.mjs`.
- Usage errors go through `usageError` (`bin/infra/help.mjs`) and exit 2 (`bank context` exits 0, `sync --msg` without a path exits 1); a hook command that fails while handling its event exits 0, bad arguments still exit 2.
- Tests sit beside their module; `npm test` (`tools/test-run.mjs`) collects `*.test.mjs` only from `bin`, `tools`, `guards`, `adapters`, `plugin`.

## Invariants and gotchas

- Hooks run the code behind `~/.config/luna-bank/framework`, so an edit in the linked checkout is live at once.
- Changes to `hooks/hooks.json` and `prompts/agents/` (Claude Code reads a staged plugin copy), model sheets, bot `SOUL.md`, agy hooks, and new skills or commands reach a machine only after `bank setup`. The plugin copy of `prompts/commands/` also stays old until then, although the linked skills are live.
- `bank setup` run from a worktree with the real HOME relinks the install's framework links to that worktree.
- A link or generated file added to `setup` needs its removal in `uninstall.mjs`; the pstack plugin and bot `SOUL.md` are kept on purpose.
- A hook added for one CLI does not reach the other two; the session context list is repeated in `hooks.json` and both adapters.
- `bank sync` commits every file in `<bank>` except secret hits and ignored paths; put local state under `.cache/` through `initCacheDir`.
- Guards fail open: a broken guard blocks nothing and is noted at most once per session; check the `errors` column of `bank guard list`.
- Prompt paths and report lines are parsed: `prompts/commands/lead/SKILL.md`, `/lead <id>`, `prompts/agents/<role>.md` (`roleFromSpec`, `LEAD_KICKOFF_RE`), `VERDICT:`/`REVIEWED:` (`parseReportFields`). Renaming one drops role or review rows silently.
- `bank context` truncates the `glossary`, `protocol` and `rules` outputs, and Claude's subagent block, at 10000 chars or `context.slice_max_chars`, whichever is lower.
- `bank check` fails on a `prompts/protocol/*.md` file named in neither `prompts/group-protocol.md` nor `CLAUDE.md` (`backlog.md` excepted), and on a model name outside the `Models` table in role, pstack or dispatch prompts.
- The opencode session-handle file is written by `tui.js` and read by both `bank.js` and `role-map.mjs`, each with its own path code.
- A new file the plugin board reads must be added to `bankFingerprint` (`plugin/lib/rev.mjs`), or the status bar and board do not refresh.
- `prompts/skills/utility/gemini-research/scripts/ask-gemini.mjs` is a symlink; edit `tools/ask-gemini/`.

## Docs map

| folder | holds | naming |
| --- | --- | --- |
| `docs/policies/` | standards for changing code, prompts, hooks, pstack | `<topic>-standards.md` |
| `docs/spec/<area>/` | promised behaviour of `memory` (CLI) and `plugin` | `README.md` |
| `prompts/protocol/` | rules an agent reads at the step that needs them | `<topic>.md` |
