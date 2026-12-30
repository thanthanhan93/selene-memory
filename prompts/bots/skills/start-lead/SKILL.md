---
name: start-lead
description: Launch, verify, recover, or move a ticket lead in Orca. Use when starting a ticket lead (opencode, agy, claude), attaching a worktree to the current bot, checking agy 3p-weekly quota, or moving a running lead to Home.
---

# Start or manage a ticket lead

Helper script: `/bin/bash skills/start-lead/start-lead.sh <command>` (run from this bot's home folder).

When a lead's terminal fails to become ready, retry in an Orca terminal; never replace it with a structured worker.

`<icon>` in the titles below: `✨` cheap, `🧠` claude-only, `🏢` company.

## 1. Check agy quota before running Claude models on agy

```bash
/bin/bash skills/start-lead/start-lead.sh check-quota
```

Checks the `3p-weekly` bucket of `orca account list --json` (not the Gemini figure).

## 2. Attach worktree to this bot

```bash
/bin/bash skills/start-lead/start-lead.sh attach-worktree <worktree-path> '<icon> <id>: <title>'
```

Sets the worktree's parent to this bot's home folder and its display name to the title, then verifies ownership against the `botHome: true` entry in `orca worktree ps --json` whose path matches the current directory.
To check the owner without changing it, run `check-worktree <worktree-path>`.

## 3. Hand the ticket to the launched terminal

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

## 4. Move a running lead from a side chat to Home

A lead reports only to the chat that started it. To move it to Home while keeping its terminal context:

1. From Home, run `orca orchestration worker-abandon --dispatch <old-dispatch-id>`.
2. Run section 3 step 4 with the same terminal handle.
3. Record the new dispatch on the ticket (`bank backlog status <id> running --dispatch <new-ctx>`).
4. Reassign the item:
   ```bash
   orca bot item reassign <n> --to bot:<bot-name> --chat <home-chat-id>
   ```
