# Bank Orca Plugin Spec

## Surfaces

- **Right sidebar panel (`bank`)**: moon icon, `entry: "ui/sidebar.html"`, `whenHidden: "keep"`. Renders a single-pass grouped tree (`group` -> `guide`, `howto`, other files, `knowledge` by repo; global knowledge last), group filter, and debounced worker search (`bankSearch`).
- **Kanban editor (`board`)**: `Bank.bankboard`, `entry: "ui/tab.html"`, `frame: "isolated"`. Displays the ticket board, picker, search, drag/drop status moves, and ticket detail pane. Clicking a Bank file link opens it in the reader tab via `openFile`.
- **Reader editor (`reader`)**: `Bank.bankread`, `entry: "ui/reader.html"`, `frame: "isolated"`. Opens clicked Bank files (`.md`, `.json`, `.jsonl`) in a single editor tab with Back/Forward history navigation and clickable internal file links.

Both workspace files (`Bank.bankboard`, `Bank.bankread`) are created in the focused local workspace and added to `.git/info/exclude` so they are never committed.

## Message contract

- `openFile({ path })`: validates `path` with `describePath`, stores `lastPath`, ensures `Bank.bankread` is open in the focused local workspace, and emits `bank.open` with `{ path }`. Returns `{ ok: true, path, opened, message }` or throws `invalid_params`.
- `currentFile()`: returns `{ path }` for the most recently requested file so a newly mounted reader tab loads immediately with no race.
- `bank.open` event (`{ path }`): sent by the worker to switch an already-open reader tab in place and update `aria-current="true"` in the sidebar.
- Existing handlers remain unchanged: `board`, `ticket`, `log`, `move`, `files`, `file`, `bankSearch`.

## Themes & view state

- Ten themes live in `plugin/ui/theme.css` and `plugin/ui/theme.js` with `indigo` as the default: `indigo`, `light`, `dark`, `terminal`, `orca`, `forest`, `ember`, `rose`, `paper`, `sea`.
- Theme selection is stored under `theme` in `orca.storage` (`storage:own`) and synced across all three frames via `storage.onDidChange`.
- Each frame persists its own view state under a dedicated key (`state:kanban`, `state:sidebar`, `state:reader`) and loads it before the first draw.
- A stored group, repo, ticket, log, or file that no longer exists falls back cleanly without showing an error banner.

## Capabilities & security boundaries

- Manifest version 2, `engines.orca: ">=1.4.300"`, `execution: "trusted-worker"`.
- Capabilities: `storage:own`, `workspace:read`, `workspace:write`. No new capabilities are added.
- The worker serves files only under `groups/` and `knowledge/` (`.md`, `.json`, `.jsonl`) and rejects `..`, absolute paths, and symlinks leaving those folders. `me.md` and `work/` are never served.
- All text sent to the UI is masked; the UI escapes all rendered text and opens only `http(s)` links externally.

## Performance budget

- Sidebar tree build and HTML render must complete in `<= 16 ms` on a synthetic one-year bank (~365 files), measured by `node tools/perf-bank.mjs`.
