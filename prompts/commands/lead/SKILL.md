---
name: lead
description: Runs one backlog item to a merge-ready PR (never merges) via subagents, checks, independent review, Todo, and log. Use for /lead <item-id> [preset].
argument-hint: "<item-id> [preset]"
disable-model-invocation: true
---

Binds this session to one item through a merge-ready PR (never merge).
**Coordinator** (bot/owner): **coordinator-spawned** with Task/Dispatch ID, else **owner-invoked**.
Orca's "no subagents" note is overridden: hiring in-session subagents is this task.

## Steps

1. **Set up.**
   - First, before any other step: read the `poteto-mode` skill's `SKILL.md` in full (via the skill tool, or the file-read tool where the CLI has none), then record the chosen playbook with `bank backlog comment <id> "Playbook: <name>"`; also Read `~/.config/luna-bank/framework/prompts/pstack/bank.md`.
   - Run `bank context lead` to register this session as lead and load any missing group-memory sections.
   - Preset: default `cheap`; Read `~/.config/luna-bank/framework/prompts/protocol/dispatch.md`, `~/.config/luna-bank/framework/prompts/pstack/models.md`.
   - Run `bank backlog show <id>`; Read `Plan:` if present.
   - Newest `HANDOFF: <log>` comment on ticket: Read that log's `Handoff:` first; verify leftover commits/edits via git; never redo finished work.
   - No `HANDOFF:` comment, but leftover commits or edits on the worktree: read the git log, status, and diffs, rerun the tests, commit finished edits, and redo only the failing or unfinished part.
   - Owner-invoked: run `bank backlog start <id> --assignee <agent>` (`~/.config/luna-bank/framework/prompts/protocol/backlog.md` `Commands` `start`); Read `~/.config/luna-bank/framework/prompts/protocol/kanban.md`.
   - Coordinator-spawned: worktree and claim exist; never run `bank backlog status`; use `bank backlog comment <id>` and `bank backlog todo`.

2. **Delegate.**
   - Run helpers as in-session subagents in `.worktrees/<id>` (no `isolation`), letting `poteto-mode` pick which helper and when, with `reviewer` independent of the author.
   - `~/.config/luna-bank/framework/prompts/pstack/models.md` is the starting point; a change of model records the reason in a `DEFAULT:` comment.
   - Subagent prompt prefix: `Read ~/.config/luna-bank/framework/prompts/agents/<role>.md and act as that role.`, naming `.worktrees/<id>`, scope/files, checks; ask each subagent for any new fact about a tool or system we do not build, with the command or source that proves it.
   - Keep role report formats verbatim; for `reviewer` (`~/.config/luna-bank/framework/prompts/agents/reviewer.md`), keep `VERDICT:` and `REVIEWED:` (ledger hook parses `VERDICT:`).
   - Subagent reports such a fact: write it per protocol `Knowledge` `Write` and name the note path in the reply; no proof, log it under `Open:` only.
   - Decision in the ticket's `Settled` whose wording later work must keep: have the implementer write it to its repo `docs/` owner in this PR.

3. **Check and review.**
<<<<<<< HEAD
   - Implementer done: run applicable tests and CI gates on that head, then read the full diff yourself.
   - When the ticket or the playbook requires an independent reviewer (`bug-fix` names its cases): hire independent `reviewer` with resolved SHAs `<base-sha>..<head-sha>` (never refs).
   - `CHANGES`/`REJECT`: hire `implementer` to fix (commit on top, never amend).
   - Two failed rounds: stop and report blocked with the finding, its evidence and the assumption the fixes share.
   - Coordinator or owner authorizes one more round: run `implementer` with `escalation` (`~/.config/luna-bank/framework/prompts/pstack/models.md`), then review once more; if that fails, stop and report blocked again.

4. **Open the PR.**
   - Before PR: `git fetch`, merge `origin/<default-branch>` (never rebase), run full suite on final head.
   - Independent review required: get `reviewer` `APPROVE` on exact final head before the PR.
=======
   - Implementer done: run applicable tests and CI gates on that head before review.
   - Review: hire independent `reviewer` with resolved SHAs `<base-sha>..<head-sha>` (never refs).
   - `CHANGES`/`REJECT`: hire `implementer` to fix (commit on top, never amend).
   - Two failed rounds: re-run `implementer` with `escalation` (`~/.config/luna-bank/framework/prompts/pstack/models.md`); if blocking finding survives, stop and report blocked with finding + evidence.

4. **Open the PR.**
   - Before PR: `git fetch`, merge `origin/<default-branch>` (never rebase), run full suite on final head, get independent `reviewer` `APPROVE` on exact final head.
>>>>>>> origin/main
   - PR: open ready (`~/.config/luna-bank/framework/prompts/pstack/bank.md`); own until merge-ready (CI green, no conflict, no open thread).

5. **Close and report.**
   - Start this step only when step 4 holds in full on the final head, CI green included.
   - Read `~/.config/luna-bank/framework/prompts/protocol/kanban.md` (`Todo`, `Review`), run `bank backlog show <id>`, tick finished Todos (`bank backlog todo <id> --done ...`).
   - Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log before reporting.
<<<<<<< HEAD
   - Coordinator-spawned: send `worker_done` once with PR URL, final head SHA, reviewer verdict on that head (or `no independent review required` with the playbook name), log path, exact checks + results, what was not checked, and one `Knowledge:` line naming each note added, corrected or invalidated with its source (`Knowledge: none` when no note changed).
=======
   - Coordinator-spawned: send `worker_done` once with PR URL, final head SHA, reviewer verdict on that head, log path, exact checks + results, what was not checked, and one `Knowledge:` line naming each note added, corrected or invalidated with its source (`Knowledge: none` when no note changed).
>>>>>>> origin/main
   - Owner-invoked: report same summary; stay open.

## Always
- Item code, tests, repo docs: never edit yourself.
- Own edits: session log, backlog comments/Todos, checks, merging `origin/<default-branch>`, opening PR, knowledge notes (`knowledge/`).
- No Orca worker; stay on this CLI.
- Never merge.
- Background suite running: never end turn until done.

## When it happens

### Woken up
- Coordinator-spawned in Orca: run `orca orchestration check --terminal <handle>` first; status commands (`worker-show`, `run-show`, `worker-list`) never list replies.
- After an `ask`, check the coordinator inbox as well as the child run inbox: the reply can land in either.
- Replies: restate each in one line; act on all before next unit or turn end.
- None: say "still waiting", end turn (only after checking).
- Never end turn with unread or unacted replies.

### Need a decision or blocked
Coordinator-spawned: `orca orchestration ask` and wait. Owner-invoked: ask owner.
- Reversible owner choice: pick default, `bank backlog comment <id> "DEFAULT: <choice> - owner to confirm"`, continue.
- Non-reversible choice or unreachable finish line: ask and wait.
- `agy` quota/account-changed error: report and wait; never switch the shared `agy` account.
- Blocked after escalation: report finding and evidence.
- Stress/load-heavy run: add `stress-test` tag if missing (`bank backlog tag add`, `~/.config/luna-bank/framework/prompts/protocol/backlog.md` `Commands`), ask load window, finish before close, report end immediately.

### Handoff at context limit
- Hook `Context <N>k tokens, past the lead limit`: hand over (skip if `worker_done` sent).
- No new unit; finish current (subagent done, reviewed, committed).
- Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log with `Handoff:` (`~/.config/luna-bank/framework/prompts/protocol/log.md` `Handoff`), incl. PR and pinned head SHA.
- Run `bank backlog comment <id> "HANDOFF: <log path>"`; no create, claim, release or status.
- Ask coordinator to replace you (limit reached; `HANDOFF:` comment posted) and wait.
