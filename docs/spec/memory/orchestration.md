# Orchestration

Orchestration connects a ticket to the people and agents responsible for its result.
Kanban owns the ticket state, and the ledger records dispatch and review evidence.
The orchestration procedure is defined in the [Kanban protocol](../../../prompts/protocol/kanban.md) and [dispatch protocol](../../../prompts/protocol/dispatch.md).
Orca manages its own worker runtime. Memory records the ticket and the work events needed to follow it.

## Assign and track work

1. Reuse an existing ticket when it covers the goal. The ticket gives the assigned agent the intent and remaining work.
2. The bot or coordinator moves the ticket state when one runs the item. Otherwise the session holding the claim moves it. Other sessions report progress without moving its state.
3. An agent starts in the item's worktree. When an Orca worker owns the ticket, the ticket records its dispatch so that the owner can match the active work to the claim.
4. The assignee updates the ticket's Todo before reporting work complete or leaving it unfinished. An obstacle that stops work is recorded with its reason.
5. After the pull request opens, the ticket mover moves the item to review. A merge decision and the ticket's completion conditions remain separate from the worker's completion report.

## Continue unfinished work

A worker that finishes its assignment sends a completion report.
A dispatched worker at its context limit sends a [worker handoff](sessions.md#context-limits) to the coordinator.
The coordinator can continue the work in the same worktree with a replacement after confirming the old worker has stopped.

The backlog can show that a lead stopped, that a dispatched child worker died, or that a running ticket has no live worker.
These flags help the coordinator find work that needs attention. They do not close the ticket.
The current claim prevents another branch from silently taking over.
A retry after interrupted ticket setup must resume the existing claim and worktree or report the conflict.

## Review evidence

A review identifies its result and what was checked.
A new verdict or reviewed range is a new round, whereas a repeated delivery of the same review does not create another ledger review.
A worker completion event alone does not close the ticket.
See [ledger behavior](agents.md#ledger) and [Kanban close conditions](kanban.md#close-and-sync).
