# Bank plugin for Orca

The plugin shows the bank kanban in one Orca tab and a status bar item with the counts that need you.

## Load it

1. Run `orca plugin validate plugin` from the repo root.
2. Run `orca plugin dev load <repo>/plugin`; Orca prints the access it asks for and a fingerprint.
3. Approve the access in Orca, or pass the fingerprint to `--approve` yourself.
4. Press the Bank item in the status bar; it creates `Bank.bankboard` in the focused workspace (kept out of git) and opens it.

## Layout

- `orca-plugin.json`: manifest with every contribution and capability.
- `worker.mjs` and `lib/`: the worker; it reads the bank through `bin/entity` and answers the tab with `orca.plugin.request`.
- `ui/`: the tab (`tab.html`, `tab.css`, `tab.js`).

## Test

`npm test` runs the `*.test.mjs` files here with a temp HOME and a temp `MEMORY_BANK`.
The tab polls every `plugin.poll_ms` (`BANK_PLUGIN_POLL_MS`) milliseconds and the worker answers `{ unchanged: true }` while no file the board reads has changed.
