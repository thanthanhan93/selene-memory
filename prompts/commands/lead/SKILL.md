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
   - On resumption after review started: recover the attempt, completed rounds, any changed-head check already used, and any stop from the ticket, handoff, and ledger.
     Load `review-pr` before delegating more fixes or review.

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
   - The ticket or the playbook requires an independent reviewer: load `review-pr`, then hire `reviewer` when that skill permits it.
     The `implementer` makes the fixes.

4. **Open the PR.**
   - Load the `open-pr` skill, then open the PR ready and own it until merge-ready.

5. **Close and report.**
   - Start this step only when step 4 holds in full on the final head, CI green included, or after stopping per `review-pr`.
   - Read `~/.config/luna-bank/framework/prompts/protocol/kanban.md` (`Todo`, `Review`), run `bank backlog show <id>`, tick finished Todos (`bank backlog todo <id> --done ...`).
   - Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log before reporting.
   - After a stop under `review-pr`: record the fix attempt, completed rounds, and stop on the ticket before reporting.
   - Coordinator-spawned: send `worker_done` once with PR URL, final head SHA, reviewer verdict with the SHA it covers and each finding still open (or `no independent review required` with the playbook name), log path, exact checks + results, what was not checked, and one `Knowledge:` line naming each note added, corrected or invalidated with its source (`Knowledge: none` when no note changed).
     If stopped under `review-pr`, name the stop and give the branch if no PR exists.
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
Coordinator-spawned: `orca orchestration ask`. Owner-invoked: ask owner.
- The ticket, the spec and the code leave a requirement open, such as what the owner will see, what happens to stored data, or whether existing behavior may change: ask with a recommended option, even when the choice is reversible, and hold only the work that depends on the answer.
- A new fact undermines a choice the owner settled: ask again.
- Any other reversible choice: pick default, `bank backlog comment <id> "DEFAULT: <choice> - owner to confirm"`, continue.
- Any other non-reversible choice or unreachable finish line: ask and wait.
- `agy` quota/account-changed error: report and wait; never switch the shared `agy` account.
- Stress/load-heavy run: add `stress-test` tag if missing (`bank backlog tag add`, `~/.config/luna-bank/framework/prompts/protocol/backlog.md` `Commands`), ask load window, finish before close, report end immediately.

### Handoff at context limit
- Hook `Context <N>k tokens, past the lead limit`: hand over (skip if `worker_done` sent).
- No new unit; finish current (subagent done, reviewed, committed).
- Read `~/.config/luna-bank/framework/prompts/protocol/log.md`; write log with `Handoff:` (`~/.config/luna-bank/framework/prompts/protocol/log.md` `Handoff`), incl. PR and pinned head SHA.
- If review started: include the fix attempt, completed rounds, any changed-head check already used, and any stop in the handoff.
- Run `bank handoff <id> <log path>`; no create, claim, release or status.
- Ask coordinator to replace you (limit reached; `HANDOFF:` comment posted) and wait.
