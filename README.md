# selene-memory

Group memory bank CLI (`bank`): shared group context, inbox and lesson drop, search, check, sync, session logs, and hooks for Claude Code, opencode and agy.

## Prerequisites

- Node.js >= 26 (runs `.ts` natively) and `git` on `PATH`.
- Optional CLIs: Claude Code (`claude` on `PATH`, config at `~/.claude` or `$CLAUDE_CONFIG_DIR`), opencode (config at `~/.config/opencode`), agy (config at `~/.gemini`). `bank setup` always creates `~/.claude/CLAUDE.md` and the Claude skill links; the `claude` binary only runs the Claude and pstack plugin install commands (setup prints those commands when it is missing). It wires opencode only when `~/.config/opencode` exists and agy only when `~/.gemini` exists.

## Install

From a checkout of this repo (after install, `bank` is the linked CLI):

```sh
node bin/bank.ts setup --dry   # print every change, write nothing
node bin/bank.ts setup         # install
```

Run `bank setup` once on every new machine before its sessions use the bank: it creates the framework link and the per-tool files, and those belong to that machine.

`setup --dry` prints each change as `would create`, `would update`, `would relink`, `would remove` or `would run` and writes nothing. `setup` prints the sections with `created`, `updated`, `relinked`, `removed`, `installed` or `ok`; a second run reports `ok` and changes nothing. A path setup does not own is reported as `conflict`, left alone, and exits 1.

## What `bank setup` writes

- **Bank folder**: `$MEMORY_BANK`, else the target of `~/.config/luna-bank/bank`, else `~/bank`; created and `git init`-ed when missing.
- **Core links**: `~/.config/luna-bank/framework` -> this checkout; `~/.config/luna-bank/bank` -> the bank; `~/.local/bin/bank` -> `<repo>/bin/bank.ts` (prints a `PATH` hint when `~/.local/bin` is not on `PATH`).
- **Global instructions**: `~/.claude/CLAUDE.md`, and `~/.gemini/GEMINI.md` when `~/.gemini` exists, linking to `prompts/global/CLAUDE.md`.
- **Claude skills**: one link per framework skill and command under the Claude config skills folder (`~/.claude/skills` or `$CLAUDE_CONFIG_DIR/skills`), plus stale framework link cleanup.
- **Claude plugin**: stages `.claude-plugin/`, `hooks/hooks.json`, `prompts/commands` and `prompts/agents` in `~/.config/luna-bank/plugin-source` with a content-hash version; runs `claude plugin marketplace add <stage>` and `claude plugin install luna-bank@luna-bank` (or updates when installed). Without `claude`, it prints those commands instead.
- **pstack**: pins the `pstack-claude` marketplace to `v<prompts/pstack/version>`, installs `pstack@pstack-claude` for user scope, and checks the playbooks with the pinned `check-playbooks.mjs`; installs the agy plugin when `~/.gemini` and `agy` exist; links `~/.agents/playbooks/bank.md`.
- **Model sheets**: generated `pstack-models.md` for Claude (under its config dir), opencode (`~/.config/opencode/pstack-models.md`) and agy (`~/.gemini/config/pstack-models.md`) when their folders exist; `rules/pstack-models.md` links to `../pstack-models.md`; an existing `opencode.json` gains the sheet in `instructions` and the pinned pstack plugin in `plugins`; Orca Claude profile homes get a sheet link and settings pin.
- **opencode** (when `~/.config/opencode` exists): links `plugins/memory-bank.js`, `bank-session-handle`, `agents/<role>.md`, `commands/<name>.md`; an existing `cli.json` gains `./bank-session-handle` in `plugins`.
- **agy** (when `~/.gemini` exists): links skills in `~/.gemini/config/skills`; when `~/.gemini/config` exists, adds the `luna-bank` hook entry to `hooks.json`.
- **Orca bots** (when a bot folder under the Orca bots folder, `~/.orca/bots` by default, has a `bank-bot.json`): creates `SOUL.md` when missing, updates only the shared block between `<!-- bank:start -->` and `<!-- bank:end -->` while leaving bytes outside it untouched, copies shared skills (`skills/start-lead/`), and records skill hashes and last written block text/hashes in `~/.config/luna-bank/bot-souls.json`.

`bank setup` ends with `bank check` on the bank, and exits 1 when a conflict or a check error is reported.

## Uninstall

```sh
node bin/bank.ts uninstall --dry   # list removals, change nothing
node bin/bank.ts uninstall
```

`uninstall` removes only what setup owns: the `bank` CLI link, the `~/.config/luna-bank` links, global instruction links, framework skill, agent and command links in Claude, agy and opencode, `~/.agents/playbooks/bank.md`, generated model sheets and their config entries, the `~/.claude/rules/pstack-models.md` link, opencode plugin links and the `./bank-session-handle` entry, the `luna-bank` agy hook key, the `luna-bank` Claude plugin and marketplace (`claude plugin uninstall luna-bank@luna-bank`, `claude plugin marketplace remove luna-bank`; printed instead when `claude` is missing), and `~/.config/luna-bank/plugin-source` once the Claude plugin removal is confirmed.

It keeps the bank folder and its data, the pstack plugin and marketplace, bot `SOUL.md` files (with their shared block), copied `skills/start-lead/` files, and `bot-souls.json` (block text/hashes and skill hashes), user files, and symlinks that do not carry setup's names. Each kept pstack part and bot file is reported on a `kept ...` line. Removals print absolute paths; a failing removal is reported on stderr and exits 1.
