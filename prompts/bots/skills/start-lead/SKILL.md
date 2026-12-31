---
name: start-lead
description: Start, verify, recover, replace, or move a ticket lead or handing-over worker in Orca. Use when starting a ticket lead (opencode, agy, claude), attaching a worktree to the current bot, checking agy 3p-weekly quota, replacing a lead or worker, or moving a running lead to Home.
---

# Start or manage a ticket lead

Helper script: `/bin/bash skills/start-lead/start-lead.sh <command>` (run from this bot's home folder).

When a lead's terminal fails to become ready, retry in an Orca terminal; never replace it with a structured worker.

`<icon>` in the titles below: `✨` cheap, `🧠` claude-only, `🏢` company.

## 1. Start a lead

1. Re-read the ticket with `bank backlog show <id>`.
   Start only when it holds `Intent:`, Todo lines with their checks, settled decisions, scope and limits, and has no open `waits-on:`.
   What the lead must know goes into the ticket, never only into a message.
2. Settle the preset so `<icon>` is known (`✨` cheap, `🧠` claude-only, `🏢` company).
   Take the CLI from `~/.config/luna-bank/framework/prompts/protocol/dispatch.md` `Presets` and the model from `~/.config/luna-bank/framework/prompts/pstack/models.md`.
3. In the ticket's repo, run `bank backlog start <id> --assignee <cli>-lead`; it prints the worktree path.
4. On `agy` running Claude models: check quota first:
   ```bash
   /bin/bash skills/start-lead/start-lead.sh check-quota
   ```
   Checks the `3p-weekly` bucket of `orca account list --json` (not the Gemini figure).
   From this bot's home folder, attach the worktree with its display name:
   ```bash
   /bin/bash skills/start-lead/start-lead.sh attach-worktree <worktree-path> '<icon> <id>: <title>'
   ```
   Sets the worktree's parent to this bot's home folder and its display name to the title, then verifies ownership against the `botHome: true` entry in `orca worktree ps --json` whose path matches the current directory.
   To check the owner without changing it, run `check-worktree <worktree-path>`.
5. Make one Orca Item: key, title and ticket path. Reuse the ticket's item when it already has one.
6. Run `orca agent launch --agent <cli> --model <model> --surface terminal --worktree path:<worktree> --json`:
   - `claude`: `--agent claude --model <model> --effort <level>`
   - `opencode`: `--agent opencode --model <provider/model[#variant]>`, no `--effort`; use the `#variant` written beside the model in its cell, else `#high`
   - `agy`: `--agent antigravity --model <base-name>-<level>`, never a shortened alias
7. Hand the ticket to the launched terminal (section 2).

## 2. Hand the ticket to the launched terminal

Start here once `orca agent launch` has returned the terminal handle.

1. Rename the tab: `orca terminal rename --terminal <terminal-handle> --title 'Lead <id> <model>'`.
2. On `opencode`: wait until its UI is ready, because a `worker-start` sent too early can drop the brief:
   ```bash
   /bin/bash skills/start-lead/start-lead.sh wait-opencode <terminal-handle>
   ```
3. Write the spec file. It holds only `Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md` and `/lead <id> <preset>`.
4. Run `orca orchestration worker-start --terminal <terminal-handle> --item <n> --task-title '<icon> <id>: <title>' --spec-file <file>`.
5. On `opencode`: confirm the brief was accepted and the screen left `"Ask anything"`:
   ```bash
   /bin/bash skills/start-lead/start-lead.sh verify-opencode <terminal-handle>
   ```
6. If it stayed on `"Ask anything"`, recover without losing the terminal:
   - Run `orca orchestration worker-abandon --dispatch <old-dispatch-id>` (the abandoned task stays blocked).
   - Repeat steps 4 and 5.

## 3. Replace a lead

1. Replace only a lead that is out of quota, stuck or out of context.
   If it can still work: have it commit and post `HANDOFF:` first.
2. `agy` out of quota: Read `~/.config/luna-bank/framework/prompts/skills/utility/switch-agy-account/SKILL.md`, then switch to an account with quota left without asking, same preset.
   Another preset needs the owner first.
3. Confirm the old lead has stopped, start the new one in the same worktree, and comment the reason and the preset on the ticket.

## 4. Replace a worker that hands over

On a handoff message from a dispatched worker with a path:

1. Stop the old worker with `orca orchestration worker-stop --dispatch <id>`.
2. When `worker-stop` answers that the terminal is external: close that terminal with `orca terminal close --terminal <handle>`.
3. Confirm the old worker is gone before starting the next one.
4. Start a new worker in the same worktree with the handoff path in its spec, without asking the owner.

## 5. Move a running lead from a side chat to Home

A lead reports only to the chat that started it. To move it to Home while keeping its terminal context:

1. From Home, run `orca orchestration worker-abandon --dispatch <old-dispatch-id>`.
2. Run section 2 step 4 with the same terminal handle.
3. Record the new dispatch on the ticket (`bank backlog status <id> running --dispatch <new-ctx>`).
4. Reassign the item:
   ```bash
   orca bot item reassign <n> --to bot:<bot-name> --chat <home-chat-id>
   ```
