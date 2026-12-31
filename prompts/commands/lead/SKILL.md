---
name: lead
description: Runs one backlog item to a merge-ready PR (never merges) via subagents, checks, Todo, and log. Use for /lead <item-id> [preset].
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
   - Run `bank backlog show <id>`; Read `Plan:` if present.
   - Newest `HANDOFF: <log>` comment on ticket: Read that log's `Handoff:` section and its recorded code state first; verify leftover commits/edits via git; never redo finished work.
   - No `HANDOFF:` comment, but leftover commits or edits on the worktree: read the git log, status, and diffs, rerun the tests, commit finished edits, and redo only the failing or unfinished part.
   - Owner-invoked: run `bank backlog start <id> --assignee <agent>` (`~/.config/luna-bank/framework/prompts/protocol/backlog.md` `Commands` `start`); Read `~/.config/luna-bank/framework/prompts/protocol/kanban.md`.
   - Coordinator-spawned: worktree and claim exist; never run `bank backlog status`; use `bank backlog comment <id>` and `bank backlog todo`.

2. **Delegate.**
   - Run helpers as in-session subagents in `.worktrees/<id>` (no `isolation`), letting `poteto-mode` pick which helper and when, with `reviewer` independent of the author.
   - Call each role by its native agent name (`implementer`, `reviewer`, `researcher`, `thinker`; on Claude `luna-bank:<role>`), overriding pstack's default `poteto-agent`.
   - When the CLI does not list that agent: prefix the prompt with `Read ~/.config/luna-bank/framework/prompts/agents/<role>.md and act as that role.`
   - Start from this CLI's model sheet; a change of model records the reason in a `DEFAULT:` comment.
   - Brief: name `.worktrees/<id>`, scope/files, and checks; ask each subagent for any new fact about a tool or system we do not build, with the command or source that proves it.
   - Subagent reports such a fact: write it per protocol `Knowledge` `Write` and name the note path in the reply; no proof, log it under `Open:` only.
   - Decision in the ticket's `Settled` whose wording later work must keep: have the implementer write it to its repo `docs/` owner in this PR.

3. **Check and review.**
   - Implementer done: run applicable tests and CI gates on that head, then read the full diff yourself.
   - Before each review round: `git fetch`; if `origin/<default-branch>` moved, merge it (never rebase) and rerun the tests.
   - The ticket or the playbook requires an independent reviewer: hire `reviewer`, for at most two independent review rounds on a PR.
   - Hiring `reviewer`: give resolved SHAs `<base-sha>..<head-sha>` (never refs); `<base-sha>` is the newest `origin/<default-branch>` commit the branch contains, so each round covers the whole PR.
   - Round 1 returns `CHANGES`: have `implementer` fix (commit on top, never amend), then rerun tests and CI.
   - After those fixes: hire a second independent review of the whole PR on the new head, with the round 1 findings at the end of the brief.
   - If round 2 still returns `CHANGES`: stop and report the open findings to the owner without a third fix.
   - Any review returns `REJECT`: stop and report to the owner.

4. **Open the PR.**
   - Before PR: `git fetch`, merge `origin/<default-branch>` if it moved (never rebase).
   - On the final head, and again whenever the head changes: run the full suite and CI.
   - Head changed after the reviewer's `APPROVE`: skip further review only when the change is a conflict-free merge of `origin/<default-branch>` that brings in no change to a file the PR touches.
   - Any other change after `APPROVE`: hire `reviewer` once more on `<base-sha>..<head-sha>`, outside the two-round limit; the brief names `<approved-sha>` and any merge commit, and asks for a check of conflict resolutions, overlapping files and non-merge commits.
   - That check returns `CHANGES`, or a later change needs review again: stop and report to the owner.
   - Reviewer findings still open: list them in the PR body.
   - PR: open ready (`~/.config/luna-bank/framework/prompts/pstack/bank.md`); own until merge-ready (CI green, no conflict, no open thread).

5. **Close and report.**
   - Start this step only when step 4 holds in full on the final head, CI green included.
   - Read `~/.config/luna-bank/framework/prompts/protocol/kanban.md` (`Todo`, `Review`), run `bank backlog show <id>`, tick finished Todos (`bank backlog todo <id> --done ...`).
   - Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log before reporting.
   - Coordinator-spawned: send `worker_done` once with PR URL, final head SHA, reviewer verdict with the SHA it covers and each finding still open (or `no independent review required` with the playbook name), log path, exact checks + results, what was not checked, and one `Knowledge:` line naming each note added, corrected or invalidated with its source (`Knowledge: none` when no note changed).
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
- Stress/load-heavy run: add `stress-test` tag if missing (`bank backlog tag add`, `~/.config/luna-bank/framework/prompts/protocol/backlog.md` `Commands`), ask load window, finish before close, report end immediately.

### Handoff at context limit
- Hook `Context <N>k tokens, past the lead limit`: hand over (skip if `worker_done` sent).
- No new unit; finish current (subagent done, reviewed, committed).
- Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log with `Handoff:` (`~/.config/luna-bank/framework/prompts/protocol/log.md` `Handoff`), incl. PR and pinned head SHA.
- Run `bank handoff <id> <log path>`; no create, claim, release or status.
- Ask coordinator to replace you (limit reached; `HANDOFF:` comment posted) and wait.
