# Bank plugin for Orca

The plugin shows the bank kanban and the bank files (group guides, howtos, knowledge) in one Orca tab, and a status bar item with the counts that need you.
Dragging a card (or the status control in the ticket detail) changes the real ticket with `bank backlog status`.

## Load it

1. Run `orca plugin validate plugin` from the repo root.
2. Run `orca plugin dev load <repo>/plugin`; Orca prints the access it asks for and a fingerprint.
3. Approve the access in Orca, or pass the fingerprint to `--approve` yourself.
4. Press the Bank item in the status bar; it creates `Bank.bankboard` in the focused workspace (kept out of git) and opens it.

## Layout

- `orca-plugin.json`: manifest with every contribution and capability.
- `worker.mjs` and `lib/`: the worker; it reads the bank through `bin/entity` and answers the tab with `orca.plugin.request`.
- `ui/`: the tab (`tab.html`, `tab.css`, and one script per part: `kanban.js`, `drag.js`, `bank.js`, `panel.js`, `picker.js`, `tab.js`).

## Handlers

- `board`, `ticket`, `log`: the kanban, a ticket with its session log names, one session log.
- `move`: runs `process.execPath <repo>/bin/bank.mjs backlog status <id> <status> --project <p>` with `MEMORY_BANK` set; under Electron it sets `ELECTRON_RUN_AS_NODE=1`, so a Dock-launched Orca needs no `node` on its PATH. Done is refused both ways; a refusal comes back as the command's message.
- `files`, `file`, `bankSearch`: the Bank view. `file` serves only files under `groups/` and `knowledge/` (`.md`, `.json`, `.jsonl`) and refuses `..`, absolute paths and links that leave those folders. `me.md` and `work/` are never served.
- Every text sent to the tab is masked; the tab escapes it and opens only http(s) links.

## Test

`npm test` runs the `*.test.mjs` files here with a temp HOME and a temp `MEMORY_BANK`.
The tab polls every `plugin.poll_ms` (`BANK_PLUGIN_POLL_MS`) milliseconds and the worker answers `{ unchanged: true }` while no file the board reads has changed.
