# Bank Orca Plugin Spec

## Surfaces

- **Right sidebar panel (`bank`)**: moon icon, `entry: "ui/sidebar.html"`, `whenHidden: "keep"`, no theme toggle. Two tabs: `Bank` and `Học` (badge shows waiting Hoc proposals). The `Bank` tab renders a single-pass tree: `me.md` pinned at the top outside groups, `groups/learn/` hidden, each `group` -> fixed system files (`guide.md`, `group.json`, `cases.jsonl`, `inbox.jsonl`) then `howto`, `knowledge` by repo, and other files, then `Dùng chung` grouped by `global` and ungrouped repos. System files show their exact filename, a Vietnamese label hint and a highlight; invalidated notes (`dead`) are hidden by default with a scoped count toggle; group filter and debounced worker search (`bankSearch`). The `Học` tab lists proposal days (`learnDays`, 30 shown at a time) or target files (`Theo file`), with a group filter, debounced `learnSearch` and a badge count; clicking a day or target opens the reader through `openLearn`.
- **Kanban editor (`board`)**: `Bank.bankboard`, `entry: "ui/tab.html"`, `frame: "isolated"`. Displays the ticket board, picker, search, drag/drop status moves, and ticket detail pane. Clicking a Bank file link opens it in the reader tab via `openFile`.
- **Reader editor (`reader`)**: `Bank.bankread`, `entry: "ui/reader.html"`, `frame: "isolated"`. Opens clicked Bank files (`.md`, `.json`, `.jsonl`) and Hoc views (a proposal day or target file) in a single editor tab with Back/Forward history across both, clickable internal file links, and Hoc actions (`learnDecide`, and `learnApplyRecs` for the proposals currently shown).
- **Status bar item (`bank`)**: `☾ Bank` plus counts waiting on the owner (`!`), review (`◎`), blocked (`⊘`) and Hoc proposals (`✎<n>`), refreshed on `bankFingerprint` every `plugin.poll_ms`.

Both workspace files (`Bank.bankboard`, `Bank.bankread`) are created in the focused local workspace and added to `.git/info/exclude` so they are never committed.

## Message contract

- `openFile({ path })`: validates `path` with `describePath`, stores the last view (`kind: "file"`), ensures `Bank.bankread` is open in the focused local workspace, and posts `bank.open` with `{ path, id }`. Returns `{ ok: true, path, id, opened, message }`, or rejects `invalid_params` for a path outside the Bank view. `opened` is `false` with `message` when no focused local workspace is open.
- `currentFile()`: returns `{ path, id }` for the most recently requested Bank file.
- `openLearn({ mode, key })`: `mode` is `day` (`key` a `YYYY-MM-DD` day) or `file` (`key` a write target that `validateWriteTarget` accepts: `me.md`, `groups/<group>/guide.md`, `groups/<group>/howto/<name>.md`), stores the last view (`kind: "learn"`), ensures `Bank.bankread` is open, and posts `bank.learn` with `{ mode, key, id }`, plus `notifyOnly: true` when the caller passes `notifyOnly`. Returns `{ ok: true, mode, key, id, opened, message }`, or rejects `invalid_params`.
- `currentView()`: returns the last view (`{ kind: "file", path, id }` or `{ kind: "learn", mode, key, id }`), or `null`, so a newly mounted reader tab loads immediately with no race.
- `bank.open` and `bank.learn` events: sent by the worker to switch an open reader tab in place; the sidebar marks the current file or Hoc entry with `aria-current="true"`. A `bank.learn` event for the day or target already open reloads it, so proposals added since it was loaded appear; a `bank.learn` event with `notifyOnly: true` (the reader's own sidebar sync) only updates the reader's seen id.
- Error shape: invalid arguments reject with `code: "invalid_params"` (`invalid()` in `plugin/lib/clip.ts`); any answer over the Orca protocol limit (1 MiB or 10,000 objects) rejects with `code: "action_failed"` (`fitsAnswer` in `plugin/lib/limits.ts`); a refused action returns its `{ ok: false, message }` or failure fields as a normal answer.

## Handlers

The Bank view is read-only over bank files; only `move` changes a ticket, through `bank backlog status`, and only `learnDecide`/`learnApplyRecs` write Hoc targets.

| Handler | Reads | Writes | On failure |
|---|---|---|---|
| `board` | group `group.json`, open and done tickets, sync cache, learn index and proposals directory stamps for the rev | none | `invalid_params` on bad `rev`, `scope`, `parent`, `q` or `doneMore` |
| `ticket` | one open or done ticket, its `work/<p>/log` and `archive/` log names, sync cache, group `group.json` | none | `invalid_params` on bad project or id, or an unknown ticket |
| `log` | one `work/<p>/log/<name>` or `work/<p>/log/archive/<name>` | none | `invalid_params` on bad project or name, or a path outside the log folder |
| `move` | open ticket, project list, and `work/<p>/backlog/<id>.md` status | ticket status through `process.execPath <repo>/bin/bank.ts backlog status <id> <status> --project <p>` (`MEMORY_BANK`, `ELECTRON_RUN_AS_NODE=1` under Electron) | `invalid_params` for unknown project, bad id, bad status, `done`, or a ticket not open; the command's refusal or timeout comes back as `{ ok: false, message }` |
| `files` | `me.md`, `groups/**` and `knowledge/**` served files, knowledge frontmatter, `guide.md` for howto summaries | none | `invalid_params` on a bad `rev` |
| `file` | one served file | none | `invalid_params` for a path outside the served folders, `groups/learn/`, non-data extensions, `..`, absolute paths, or a link leaving its folder |
| `bankSearch` | served files: masked body, summary, path and name | none | `invalid_params` on empty or over-long `q`, or an over-long or separator-bearing `group` |
| `openFile` | focused local workspace | `Bank.bankread` placeholder and its `.git/info/exclude` line in the focused workspace | `invalid_params` on a path `describePath` refuses |
| `currentFile` | last file view in memory | none | none; returns `{ path: "", id: "" }` before any file |
| `openLearn` | focused local workspace | `Bank.bankread` placeholder and its `.git/info/exclude` line in the focused workspace | `invalid_params` on an unknown `mode`, a bad day or a refused target |
| `currentView` | last file or Hoc view in memory | none | none; returns `null` before any view |
| `learnDays` | `.cache/learn-index.json`, `groups/learn/<day>.jsonl` when the index is rebuilt or stale and for accepted lines, git HEAD and the commit log of `me.md`, `groups/*/guide.md`, `groups/*/howto/*.md` | `.cache/learn-index.json` when missing, corrupt or stale | no argument validation; `rev` equal to the current rev returns `{ unchanged: true, rev, pollMs }`; read errors propagate |
| `learnDay` | one `groups/learn/<day>.jsonl`, learn index, `.cache/owner-evidence/<ref>.json`, git log and diffs for unapproved edits | `.cache/learn-index.json` when missing, corrupt or stale | `invalid_params` on a day not matching `YYYY-MM-DD`; a day with no proposal file returns state `empty` |
| `learnFile` | proposals for the target from day files listed by the index, `.cache/owner-evidence/<ref>.json`, git log and diffs of the target | `.cache/learn-index.json` when missing, corrupt or stale | `invalid_params` on a target `validateWriteTarget` refuses; a `me.md` history before the first proposal day returns counts only |
| `learnSearch` | proposal day files listed by the learn index | `.cache/learn-index.json` when missing, corrupt or stale | no argument validation; empty `q` returns `{ total: 0, results: [] }`; results cap at `plugin.search_results_max` |
| `learnDecide` | one proposal line of `groups/learn/<day>.jsonl` | accepted: target text in `me.md`, `groups/<group>/guide.md` or `groups/<group>/howto/<name>.md` (all targets of the proposal together), and removes a prior dropped case; rejected: dropped case rows in each target group's `groups/<group>/cases.jsonl` (not for `delete`), and reverts prior accepted text; decision in `groups/learn/<day>.jsonl`; `.cache/learn-index.json` | `invalid_params` on a non-object input, a forbidden field (`text`, `before`, `path`, `target`, `content`), a bad day, a non-positive `number` or a status other than `accepted`/`rejected`; a refused line returns `{ ok: false, day, number, message }`, with `stale: true` when the line is not `waiting`; a failed accept leaves target files unchanged and the line `waiting` with `reason` |
| `learnApplyRecs` | the waiting lines of `groups/learn/<day>.jsonl` whose `number` is in `numbers`, the proposals shown on the page | the same writes as `learnDecide`, one line at a time | `invalid_params` on a day not matching `YYYY-MM-DD`, or on `numbers` missing or not a list of positive integers; requested numbers that are absent or no longer waiting are ignored; selected lines without an `accept`/`reject` recommendation are counted in `skipped`; per-line failures come back in `errors: [{ number, message }]` with `ok: false`; a missing day file returns `ok: true` with nothing applied |

`learnDecide` and `learnApplyRecs` write only through `applyDecisionsBatch` (`bin/entity/learn-decisions.ts`).

## Themes & view state

- Ten themes live in `plugin/ui/theme.css` and `plugin/ui/theme.js` with `indigo` as the default: `indigo`, `light`, `dark`, `terminal`, `orca`, `forest`, `ember`, `rose`, `paper`, `sea`.
- Theme selection is stored under `theme` in `orca.storage` (`storage:own`) and synced across all three frames via `storage.onDidChange`.
- Each frame persists its own view state under a dedicated key (`state:kanban`, `state:sidebar`, `state:reader`) and loads it before the first draw. The sidebar also persists the `Học` tab and its day/file mode.
- A stored group, repo, ticket, log, file, or Hoc day or target that no longer exists falls back cleanly without showing an error banner.

## Capabilities & security boundaries

- Manifest version 2, `engines.orca: ">=1.4.300"`, `execution: "trusted-worker"`.
- Capabilities: `storage:own`, `workspace:read`, `workspace:write`. No new capabilities are added.
- The Bank view (`files`, `file`, `bankSearch`) is read-only over bank files and serves files under `groups/`, `knowledge/` and bank-root `me.md` (`.md`, `.json`, `.jsonl`); it excludes `groups/learn/` and `work/`, and rejects `..`, absolute paths, and symlinks leaving those folders. `openFile` only opens the reader tab (`Bank.bankread` in the focused workspace). `groups/learn/` stays hidden from the Bank view only.
- Hoc reads `groups/learn/<day>.jsonl`, `.cache/learn-index.json`, `.cache/owner-evidence/` and git history of `me.md`, `groups/<group>/guide.md` and `groups/<group>/howto/<name>.md`. `learnDecide` and `learnApplyRecs` write accepted target text, rejected dropped cases in `groups/<group>/cases.jsonl`, decisions in `groups/learn/<day>.jsonl` and the learn index, all through `applyDecisionsBatch` (`bin/entity/learn-decisions.ts`), which refuses symlinked or escaping targets (`validateWriteTarget`), secret hits, and edits whose `before` line or target changed since the run.
- Bank-view answers mask ticket and file text with `mask` (`plugin/lib/mask.ts`). Hoc answers are not masked: `learnDays`, `learnDay`, `learnFile` and `learnSearch` send proposal text, git diff lines and search snippets as stored. The UI escapes all rendered text and opens only `http(s)` links externally.

## Performance budget

- Sidebar tree build and HTML render must complete in `<= 16 ms` on a synthetic one-year bank (~365 files), measured by `node tools/perf-bank.ts`.
