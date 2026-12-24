# Backlog item lifecycle

Who moves a backlog item through its statuses, and when. Item format and command flags: `backlog.md`.

## Statuses
- `triage`: a raw idea, not yet a task.
- `todo`: waits on another item, a condition or the owner (`waits-on:`).
- `ready`: has `Intent:` and nothing to wait on.
- `running`: an agent is working on it; others keep off.
- `review`: a reviewer or the owner checks the plan or PR.
- `blocked`: an obstacle stops it from finishing.
- `done`: finished; the file is in `backlog/done/`.

## Mover
- Status mover: the bot or coordinator when one runs the item; otherwise the session holding the item's link. Every other session records progress with `backlog comment` and never runs `backlog status`.

## Steps
- Start:
  - When an existing item covers the goal, use that item instead of creating another.
  - When the goal will outlive the session, create an item with `backlog add` and its Intent before starting work if none exists.
  - When opening a PR the session will not see merged, or stopping with the finish line unmet, create an item with `backlog add` and its Intent if none exists.
  - When work finishes in-session without meeting those conditions, no item is needed.
  - Once in the item worktree, run `backlog claim <id>` and name the id and Intent in that turn's reply.
- Running: unless the ticket was started with `backlog start`, right after the claim the mover runs `backlog assign <id> <agent>`, then `backlog status <id> running`; when an Orca worker owns the item, record its dispatch id on the item (`backlog.md` `status`) once `worker-start` returns it.
- Todo:
  - After each log write, before opening the item's PR, before reporting a unit done, and before turning away from an unfinished item, update the linked item's Todo through `backlog todo`.
  - Before each `backlog todo --done` call, run `backlog show <id>` (`backlog.md` Commands `todo`).
- Review:
  - Before opening the PR, tick finished Todo lines; after it opens, tick any line the opening finished.
  - After the PR opens, the mover runs `backlog status <id> review`.
- Blocked: when an obstacle stops the item, the mover sets `blocked` with a comment naming the obstacle (`backlog.md` `status`).
- Owner wait: merge approval stays in `review`; plan approval or an owner choice moves the item to `todo` with `--waits-on owner`.
- Done:
  - When the PR merges, `backlog sync` closes the item.
  - Before closing by hand with `backlog done`, run `git fetch` and confirm `git branch -r --contains <sha>` lists `origin/<default-branch>`.
  - Before that hand closure, compare each value or file the item names against `git show origin/<default-branch>:<path>`.
  - If a change exists only uncommitted or on an unmerged branch, commit it and open a PR; keep the item open until it merges.
  - After those checks and before `backlog done`, release the claim from the item worktree (`cd .worktrees/<id> && bank backlog release <id>`), then `git worktree remove` and `git branch -d`; use `release --force` only when the owning branch is gone.
