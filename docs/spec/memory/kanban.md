# Kanban

A ticket records a finish line, outstanding work, and the state of that work.
The project backlog is the record of whether the ticket is open or closed.
The [orchestration spec](orchestration.md) describes who moves it and how the work is assigned.

## Ticket states

| State | Meaning |
| --- | --- |
| Triage | An idea without an agreed task. |
| Todo | The ticket waits on another ticket, a condition, or an owner decision. |
| Ready | The ticket has an intent and nothing to wait on. |
| Running | An assigned agent is working on the ticket. |
| Review | A reviewer or the owner is checking the plan or pull request. Waiting for merge approval stays here. |
| Blocked | Work cannot finish until a named obstacle is resolved. |
| Done | The ticket is closed and appears in the finished backlog. |

A ticket key stays unique and is not reused after a ticket is dropped.
A parent groups work; a dependency prevents work from starting until the dependency is resolved.
Changing a parent does not change the lane.
An unknown parent, the ticket itself, or one of its descendants cannot become its parent.
Resolving a dependency lets the bank reevaluate the waiting ticket's lane.

## Claim and start

Only the branch that holds the claim can act as the current work branch.
A claim from that same branch can be repeated without taking a second claim.
An attempt by another branch reports the owner and leaves the existing claim intact.

Starting a ticket prepares a worktree, claims the ticket, assigns it, and marks it running.
A missing intent, an open dependency, or a claim by another branch prevents start before anything changes.
If start fails after some steps, it reports what finished.
A retry keeps the completed steps without writing a second claim or assignment comment.
It does not reset or delete a conflicting worktree.

## Close and sync

| Condition | Observable result |
| --- | --- |
| The linked pull request merges into the default branch after the claim, no Todo is open, and no child ticket is open. | Backlog sync closes the ticket and records the merge once. |
| The linked pull request merges but a Todo remains open. | The ticket stays open and shows the merged pull request and outstanding work. |
| The linked pull request merges but a child ticket remains open. | The ticket stays open, and sync names the open children. |
| The pull request merged before the claim or into another branch. | Backlog sync leaves the ticket open. |
| The checkout or pull request cannot be checked. | Sync does not infer a merge or close the ticket. It can still process other tickets. |
| A ticket closes. | The bank keeps its notes and comments, clears its dependency and claim, and moves it to the finished backlog. |

A manual close is separate from automatic sync.
It does not check that the work landed or that every Todo is closed; the [Kanban protocol](../../../prompts/protocol/kanban.md) makes the agent check first.
If another branch holds the claim, release, drop, and manual close leave the ticket unchanged unless explicitly forced.
Dropping or manually closing a ticket with open children also requires an explicit override.
Normal concurrent ticket writes retain each update without leaving a partial file.
