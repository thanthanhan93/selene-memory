# Bank plugin for Orca

The plugin shows the Bank kanban (`Bank.bankboard`), the Bank and Học (Hoc) tabs in Orca's right sidebar panel (moon icon, `whenHidden: "keep"`), a single Bank reader editor tab (`Bank.bankread`) with Back/Forward navigation, and a status bar item with the counts that need you (including `✎<n>` waiting Hoc proposals).
All three frames share ten themes (`Indigo` default) synced via `storage:own`, and each frame persists its own view state (`state:kanban`, `state:sidebar`, `state:reader`) loaded before the first draw.
Dragging a card (or the status control in the ticket detail) changes the real ticket with `bank backlog status`.

## Load it

1. Run `orca plugin validate plugin` from the repo root.
2. Run `orca plugin dev load <repo>/plugin`; Orca prints the access it asks for and a fingerprint.
3. Approve the access in Orca, or pass the fingerprint to `--approve` yourself.
4. Press the Bank item in the status bar to open `Bank.bankboard` in the focused workspace (kept out of git via `.git/info/exclude`), or open the Bank moon icon panel in the right sidebar. Clicking any Bank file or Hoc day/target opens/updates the single `Bank.bankread` tab.

## Layout

- `orca-plugin.json`: manifest with every contribution (`statusBarItems`, `commands`, `panels`, `customEditors`) and capability (`storage:own`, `workspace:read`, `workspace:write`). No new capabilities are required for the sidebar, reader or Học tab.
- `worker.mjs` and `lib/`: the worker; it reads the bank through `bin/entity` and answers requests with `orca.plugin.request`. `lib/open-board.mjs` creates `Bank.bankboard` and `Bank.bankread` kept out of git; `lib/reader.mjs` tracks the last file or Hoc view and posts `bank.open` / `bank.learn`; `lib/learn.mjs` serves Hoc days, day detail, per-file proposals and git history, search and decisions; `lib/learn-git.mjs` reads and caches git history and unapproved edits of the write targets.
- `ui/`:
  - Shared: `base.js`, `state.js`, `theme.js`, `theme.css`, `markdown.js`.
  - Kanban tab (`Bank.bankboard`): `tab.html`, `tab.css`, `kanban.js`, `drag.js`, `panel.js`, `picker.js`, `tab.js`.
  - Right sidebar panel: `sidebar.html`, `sidebar.css`, `sidebar.js` (Bank and Học tabs).
  - Reader tab (`Bank.bankread`): `reader.html`, `reader.css`, `reader.js`, `learn-reader.js` (Bank files and Hoc day/file views).

## Handlers

See the [plugin spec](../docs/spec/plugin/README.md#handlers) for each handler's reads, writes and failure returns.

- `board`, `ticket`, `log`: the kanban, a ticket with its session log names, and one session log.
- `move`: changes one ticket's status through `bank backlog status`.
- `files`, `file`, `bankSearch`: the read-only Bank view.
- `openFile`, `currentFile`, `openLearn`, `currentView`: open the single `Bank.bankread` tab and restore the last file or Hoc view.
- `learnDays`, `learnDay`, `learnFile`, `learnSearch`: read Hoc proposals and git history of their targets.
- `learnDecide`, `learnApplyRecs`: apply or reject Hoc proposals through `applyDecisionsBatch`.

## Themes & persisted state

- Ten themes live in `ui/theme.css` and `ui/theme.js`: `indigo` (default), `light`, `dark`, `terminal`, `orca`, `forest`, `ember`, `rose`, `paper`, `sea`. Picking a theme writes `theme` to `orca.storage`; all three frames subscribe to `storage.onDidChange` to stay in sync.
- View state is stored separately per frame (`state:kanban`, `state:sidebar`, `state:reader`) and loaded before the first draw. Missing stored items (group, repo, ticket, log, file, Hoc day or target) fall back cleanly without showing an error banner.

## Test & perf

- `npm test` (or `node --test plugin/*.test.mjs`) runs the `*.test.mjs` files with a temp HOME and a temp `MEMORY_BANK`.
- `node tools/perf-bank.mjs` generates a synthetic one-year bank (~365 files) and measures sidebar redraw plus worker `files`, `file`, and `openFile` latency (target: redraw <= 16 ms).
- `node tools/bench-learn.mjs` measures `learnDays`, `learnDay`, `learnFile`, `learnSearch` and Hoc reader rendering.
- Manual Orca timing check: load the plugin in Orca, open the Bank sidebar on a full bank, click between files, and confirm switching updates the single `Bank.bankread` tab immediately with smooth scrolling and instant theme sync across all three frames.
