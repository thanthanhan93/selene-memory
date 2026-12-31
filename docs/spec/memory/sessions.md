# Sessions

## 1. Purpose and scope

Sessions keep what a work session learned and left undone, so another session can continue without reading the old chat.

This page covers the session log, the handoff of unfinished work, and the warnings a session gets as its context fills up.
It does not cover who replaces a worker; [Orchestration](orchestration.md) does.
The [log protocol](../../../prompts/protocol/log.md) holds the exact format.

## 2. What each record holds

| Record | Written by | Holds | Read by |
| --- | --- | --- | --- |
| Session log | A session that opens a pull request, finishes work or hands over; one log per session | Done, Open and, when handing over, Handoff | Any later session, and the owner |
| Ticket handoff | A session that leaves a ticket unfinished, in its log | Settled, Pending and Next, and the state of the code | The session that takes over the ticket |
| Worker handoff | A dispatched worker at its context limit | The state of its unfinished unit, in a file in its worktree | The coordinator and the replacement worker |

| Part | Holds |
| --- | --- |
| Done | One line per piece of work or decision, with its pull request or file |
| Open | Work left undone, unsolved failures, unverified claims, and what waits on the owner |
| Settled | Decisions and finished work the next session must not redo |
| Pending | Open points and running work |
| Next | The first action, where to look, and what result shows it is done |
| State of the code | The branch, the last commit, the worktree, and any uncommitted or unpushed work |

A log is identified by its project, the time it was opened, and a short name.
A preference of the owner goes to the [inbox](learning.md#2-inputs) and a verified fact to a [knowledge note](data-model.md#5-knowledge); the log does not repeat them.

## 3. Constraints

These hold in every situation.

- Listing sessions never changes a log.
- A handoff refused because its log is incomplete leaves the log and the ticket as they were.
- A subagent never gets a context warning or a handoff request.
- A context check that cannot read its input never asks for a handoff.
- A worker handoff file never enters a commit through a normal add of all files, unless the local exclude could not be written.

## 4. Behavior

### Past sessions can be found

| When | Then |
| --- | --- |
| Someone lists recent sessions | Each log shows its project, when it opened, and whether it is closed. The current project comes first, then the others by name, with the newest logs first in each. |
| There are no logs in the period | The list says that no sessions were logged. |
| The project name is unknown | The request is refused. |
| A log is closed | It gets a close time. Closing it again keeps the first time. |

### A ticket handoff is complete or refused

| When | Then |
| --- | --- |
| The log states what is settled, pending and next, and its local links open | The state of the code is added to the log, and the ticket points to the log. |
| The log is missing, a part is missing, or a local link is broken | The handoff is refused with the reason. |
| Some work is uncommitted or unpushed | The handoff succeeds, warns, and records that work. |

### A session is told before its context runs out

| When | Then |
| --- | --- |
| A ticket lead reaches the [limit for its tool](setup.md#4-limits-the-owner-chose) | It must hand over. |
| A dispatched worker reaches the same limit | It must write a worker handoff and send it to the coordinator. If the current unit completes the task, it reports completion instead. |
| Any other main session, or a worker still below its limit, nears that limit | It is warned earlier, and told to write its log and ask the owner to compact. |
| Orca cannot confirm that a session has an active dispatch | The session is treated as an ordinary main session. |
| A lead that has not been told after a tool call, or a worker that has not been told at all, stops over its limit | Where the tool supports blocking a stop, the stop is blocked once with the handoff request. |
| It was already told that way, or its stop was already blocked | The stop is not blocked. Memory does not check whether the handoff was made. |

### Warnings do not repeat without a reason

| When | Then |
| --- | --- |
| A worker was already told and nothing changed | It is not told again. |
| The owner sends a new prompt to a lead or main session that is still over its limit | It is told again, where the [tool supports it](setup.md#3-what-works-in-each-tool). |
| A lead or main session keeps working between prompts | It is told at most once. |
| The context was compacted, or dropped below the limit | The next time it reaches the limit, it is warned again. |
| The session becomes a worker, or stops being one | The warning for its new kind can appear. |
| A main session or lead runs for many turns without a new log | It is reminded to write one. A worker is not. |
