# Session log format

## File

- Path `work/<project>/log/<YYYY-MM-DD>-<HHMM>-<slug>.md`; stamp with `date +%Y-%m-%d-%H%M`.
- One log per session: update it, never write a second one.
- Write it with the file write tool at the absolute path.

## Structure

- Headings `Done:`, `Open:` and, only when handing over, `Handoff:`, in that order, plain (`Done:`, never `## Done:`).
- A heading stands alone on its line; every item is a `- ` bullet, one line; empty is `- none`.
- What the owner wants from now on goes to the group inbox, and a verified fact goes to a knowledge note: neither is repeated here.

## Done

- One line per piece of work or decision with its PR or path, rewritten on update. No SHAs, timings, file lists or check states: git and the PR hold them.
- A bank file written ends the line `(bank: <path>)`.

## Open

- Work left undone, an unsolved failure, a claim nobody has verified, and anything waiting on the owner.
- An item already in the backlog is one pointer line `(backlog <id>)`, never restated.

## Handoff

- Overwritten on each handoff of the session.
- Three groups: **Settled** (decisions and finished work, as pointers), **Pending** (open items, running leads, unverified points) and **Next** (immediate actions, hard constraints, skills to use).
- In **Next**, state the first action, where to look, and what result confirms it is done, so the receiving session can start without reading the old chat.
- Post through `bank handoff <ticket> <log>`: it refuses unless the file exists, `Handoff:` has `Settled`, `Pending` and `Next`, and every local file link in `Handoff:` opens.
- It records a `Code state` block (branch, last commit, worktree, uncommitted files, unpushed status) inside `Handoff:` and posts `HANDOFF: <log>` on the ticket; uncommitted or unpushed work prints a warning without refusing.
