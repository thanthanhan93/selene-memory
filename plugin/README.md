# Bank plugin for Orca

The plugin shows the Bank kanban (`Bank.bankboard`), the Bank file tree in Orca's right sidebar panel (moon icon, `whenHidden: "keep"`), a single Bank reader editor tab (`Bank.bankread`) with Back/Forward navigation, and a status bar item with the counts that need you.
All three frames share ten themes (`Indigo` default) synced via `storage:own`, and each frame persists its own view state (`state:kanban`, `state:sidebar`, `state:reader`) loaded before the first draw.
Dragging a card (or the status control in the ticket detail) changes the real ticket with `bank backlog status`.

## Load it

1. Run `orca plugin validate plugin` from the repo root.
2. Run `orca plugin dev load <repo>/plugin`; Orca prints the access it asks for and a fingerprint.
3. Approve the access in Orca, or pass the fingerprint to `--approve` yourself.
4. Press the Bank item in the status bar to open `Bank.bankboard` in the focused workspace (kept out of git via `.git/info/exclude`), or open the Bank moon icon panel in the right sidebar. Clicking any Bank file opens/updates the single `Bank.bankread` tab.

## Layout

- `orca-plugin.json`: manifest with every contribution (`statusBarItems`, `commands`, `panels`, `customEditors`) and capability (`storage:own`, `workspace:read`, `workspace:write`). No new capabilities are required for the sidebar or reader.
- `worker.mjs` and `lib/`: the worker; it reads the bank through `bin/entity` and answers requests with `orca.plugin.request`. `lib/open-board.mjs` creates `Bank.bankboard` and `Bank.bankread` kept out of git; `lib/reader.mjs` tracks the last opened file and posts `bank.open`.
- `ui/`:
  - Shared: `base.js`, `state.js`, `theme.js`, `theme.css`, `markdown.js`.
  - Kanban tab (`Bank.bankboard`): `tab.html`, `tab.css`, `kanban.js`, `drag.js`, `panel.js`, `picker.js`, `tab.js`.
  - Right sidebar panel: `sidebar.html`, `sidebar.css`, `sidebar.js`.
  - Reader tab (`Bank.bankread`): `reader.html`, `reader.css`, `reader.js`.

## Handlers

- `board`, `ticket`, `log`: the kanban, a ticket with its session log names, one session log.
- `move`: runs `process.execPath <repo>/bin/bank.mjs backlog status <id> <status> --project <p>` with `MEMORY_BANK` set; under Electron it sets `ELECTRON_RUN_AS_NODE=1`, so a Dock-launched Orca needs no `node` on its PATH. Done is refused both ways; a refusal comes back as the command's message.
- `files`, `file`, `bankSearch`: the Bank sidebar and reader. `file` serves files under `groups/`, `knowledge/` and bank-root `me.md` (`.md`, `.json`, `.jsonl`), excludes `groups/learn/` and `work/`, and refuses `..`, absolute paths and links that leave those folders.
- `openFile`, `currentFile`: validates a Bank file path with `describePath`, creates/opens the single `Bank.bankread` editor tab, posts `bank.open` with `{ path }` so an already-open reader switches in place, and returns `{ path }` on mount to avoid races.
- Every text sent to any frame is masked; the UI escapes it and opens only http(s) links.

## Themes & persisted state

- Ten themes live in `ui/theme.css` and `ui/theme.js`: `indigo` (default), `light`, `dark`, `terminal`, `orca`, `forest`, `ember`, `rose`, `paper`, `sea`. Picking a theme writes `theme` to `orca.storage`; all three frames subscribe to `storage.onDidChange` to stay in sync.
- View state is stored separately per frame (`state:kanban`, `state:sidebar`, `state:reader`) and loaded before the first draw. Missing stored items (group, repo, ticket, log, file) fall back cleanly without showing an error banner.

## Test & perf

- `npm test` (or `node --test plugin/*.test.mjs`) runs the `*.test.mjs` files with a temp HOME and a temp `MEMORY_BANK`.
- `node tools/perf-bank.mjs` generates a synthetic one-year bank (~365 files) and measures sidebar redraw plus worker `files`, `file`, and `openFile` latency (target: redraw <= 16 ms).
- Manual Orca timing check: load the plugin in Orca, open the Bank sidebar on a full bank, click between files, and confirm switching updates the single `Bank.bankread` tab immediately with smooth scrolling and instant theme sync across all three frames.
