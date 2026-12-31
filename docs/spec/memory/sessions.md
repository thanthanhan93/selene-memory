# Sessions

A session log lets another session see what happened without rereading the conversation.
A handoff records what the next session needs to continue unfinished work.
Context checks warn or require a handoff when a session approaches its limit.

## Log and handoff

Recent sessions are listed by project and show whether their logs are open or closed.
Listing recent sessions does not modify logs.
Closing a log stamps its close time once.

A handoff for a ticket requires a readable log with settled decisions, pending questions, next steps, and valid local links.
The handoff records the branch, commit, and worktree state in the log and links the log from the ticket.
Uncommitted or unpushed work produces a warning and is recorded in the handoff.
A missing log, invalid handoff, or unresolved link leaves the log and ticket unchanged.

## Context limits

| Session | Observable result at the applicable limit |
| --- | --- |
| Ticket lead | The context check requires a handoff. On hosts that support blocking at stop, the stop check enforces it. |
| Active dispatched worker | The context check requires a handoff under the same per-CLI limit as a lead. If the current unit completes the assignment, the worker reports completion instead. |
| Ordinary main session | The session gets an earlier warning to record its work and prepare to compact. It is not treated as a worker if its dispatch has completed or cannot be verified. |
| Subagent | The context check does not apply the main-session warning or handoff. |

A warning does not repeat for every tool call while the session remains in the same context state.
Compaction, a drop below the threshold, or a change between active worker and ordinary session allows the next applicable warning.
An unreadable usage record does not trigger a handoff by itself.
A lead or ordinary main session without a fresh log can also receive a reminder during its turns.

A ticket lead follows the ticket log handoff procedure.
A dispatched worker at the context limit instead records its state in the worktree and sends that handoff path to its coordinator.
The worker must not start another unit or compact while waiting for replacement.
