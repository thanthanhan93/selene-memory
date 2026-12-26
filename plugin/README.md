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

- `board`, `ticket`, `log`: read only; the kanban, a ticket with its session log names, one session log. Long text is clipped to `plugin.text_max_bytes`.
- `move`: runs `process.execPath <repo>/bin/bank.mjs backlog status <id> <status> --project <p>` with `MEMORY_BANK` set; under Electron it sets `ELECTRON_RUN_AS_NODE=1`, so a Dock-launched Orca needs no `node` on its PATH. Done and bad input are refused with `invalid_params`; a command refusal or timeout comes back as `{ ok: false, message }`.
- `files`, `file`, `bankSearch`: the Bank view only, read-only. `file` serves files under `groups/`, `knowledge/` and bank-root `me.md` (`.md`, `.json`, `.jsonl`), excludes `groups/learn/` and `work/`, and refuses `..`, absolute paths and links that leave those folders. `files` and `bankSearch` use the same served set, so `groups/learn/` stays hidden from the Bank view only.
- `openFile`, `currentFile`, `openLearn`, `currentView`: validate a Bank file path with `describePath` or a Hoc day/target (`YYYY-MM-DD` or a write target accepted by `validateWriteTarget`), create/open the single `Bank.bankread` editor tab, and post `bank.open` with `{ path, id }` or `bank.learn` with `{ mode, key, id }` so an already-open reader switches in place. `currentFile` returns `{ path, id }` and `currentView` the last file or Hoc view (or `null`) on mount to avoid races. Bad input rejects `invalid_params`; `openFile` and `openLearn` return `{ ok, opened, message }`.
- `learnDays`: reads `.cache/learn-index.json` (rebuilt from `groups/learn/<day>.jsonl` when missing, corrupt or stale), the day files, and git history of `me.md`, `groups/*/guide.md`, `groups/*/howto/*.md` for unapproved edits; writes only the index when missing, corrupt or stale. `rev` equal to the current rev returns `{ unchanged: true, rev, pollMs }`; `group` filters `files`; bad input is not rejected.
- `learnDay`: reads one `groups/learn/<day>.jsonl`, the learn index, owner-evidence records and git log for unapproved edits; writes only the learn index when stale; a missing day file returns state `empty`; a day not matching `YYYY-MM-DD` rejects `invalid_params`.
- `learnFile`: reads proposals for one target (`me.md`, `groups/<group>/guide.md`, `groups/<group>/howto/<name>.md`) via the index, owner-evidence records, and the target's git log and diffs; writes only the learn index when stale; a refused target or unsafe path rejects `invalid_params`.
- `learnSearch`: reads proposal day files through the learn index (writing the index when stale); empty `q` returns no results; results cap at `plugin.search_results_max`; no argument rejection.
- `learnDecide` / `learnApplyRecs`: write only through `applyDecisionsBatch` (`bin/entity/learn-decisions.mjs`). Accept writes the proposal text into its targets (all targets together, atomic) and removes a prior dropped case; reject records dropped cases in each target group's `cases.jsonl` and reverts prior accepted text; both update the decision in `groups/learn/<day>.jsonl` and `.cache/learn-index.json`. `learnDecide` rejects `invalid_params` on bad input or a forbidden field (`text`, `before`, `path`, `target`, `content`) and returns `{ ok: false, day, number, message }` for a refused line (`stale: true` when not waiting; a failed accept leaves target files unchanged and the line `waiting` with `reason`). `learnApplyRecs` rejects `invalid_params` on a bad day and returns `{ ok, day, applied, skipped, errors }`, with per-line failures in `errors: [{ number, message }]`.
- Every handler answer is capped at 1 MiB and 10,000 objects (`lib/limits.mjs`), rejecting `action_failed` above it.
- Bank-view text is masked (`lib/mask.mjs`). Hoc answers are not masked: `learnDays`, `learnDay`, `learnFile` and `learnSearch` send proposal text, git diff lines and search snippets as stored. The UI escapes all rendered text and opens only http(s) links.

## Themes & persisted state

- Ten themes live in `ui/theme.css` and `ui/theme.js`: `indigo` (default), `light`, `dark`, `terminal`, `orca`, `forest`, `ember`, `rose`, `paper`, `sea`. Picking a theme writes `theme` to `orca.storage`; all three frames subscribe to `storage.onDidChange` to stay in sync.
- View state is stored separately per frame (`state:kanban`, `state:sidebar`, `state:reader`) and loaded before the first draw. Missing stored items (group, repo, ticket, log, file, Hoc day or target) fall back cleanly without showing an error banner.

## Test & perf

- `npm test` (or `node --test plugin/*.test.mjs`) runs the `*.test.mjs` files with a temp HOME and a temp `MEMORY_BANK`.
- `node tools/perf-bank.mjs` generates a synthetic one-year bank (~365 files) and measures sidebar redraw plus worker `files`, `file`, and `openFile` latency (target: redraw <= 16 ms).
- `node plugin/bench-learn.mjs` measures `learnDays`, `learnDay`, `learnFile`, `learnSearch` and Hoc reader rendering.
- Manual Orca timing check: load the plugin in Orca, open the Bank sidebar on a full bank, click between files, and confirm switching updates the single `Bank.bankread` tab immediately with smooth scrolling and instant theme sync across all three frames.
