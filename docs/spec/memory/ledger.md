# Ledger

## 1. Purpose and scope

The ledger records who did what on a ticket and when, so the owner and agents can check the history of the work.

This page covers which events are recorded and how repeated events are counted.
It does not decide a ticket's state; [Kanban](kanban.md) does.

## 2. Events

Each entry shows the time, project, event, and the session, role and ticket when they are known.

| Event | Recorded when |
| --- | --- |
| Dispatch | A helper or an Orca worker is started, or fails to start |
| Lead start | A session is told to lead a ticket |
| Unit done | A dispatched helper or worker finishes |
| Review | A reviewer gives a verdict |
| Pull request opened | An agent opens a pull request |
| Ticket change | A ticket is added, claimed, assigned, moved, closed or dropped |
| Merge | Backlog sync closes a ticket because its pull request merged |

Ticket comments, Todo changes and closing a log are not recorded.

## 3. Constraints

These hold in every situation.

- The same event delivered twice is recorded once.
- A finished unit is counted only when its dispatch is known.
- A review without a verdict is never recorded as a review.
- Reading the ledger never changes it.

## 4. Behavior

### Repeated events do not inflate the history

| When | Then |
| --- | --- |
| A session gets the instruction to lead again | No second lead start is recorded. |
| The same unit reports completion again | No second unit is recorded. |
| The same review is delivered again | No second review is recorded. |
| A reviewer gives a new verdict, or reviews a new range | It is recorded as a new review round. |

### Missing information does not become a false record

| When | Then |
| --- | --- |
| A completion has no matching dispatch | No finished unit is recorded, even if the dispatch appears later. |
| A review has a verdict but no matching dispatch | The review is recorded. |
| A subagent starts without a named model | The entry says that it inherits its model. |
| The event cannot be read | Nothing is recorded, and the agent's work continues. |
| agy opens a pull request | It is not recorded, because agy does not report enough to identify it. |

### The history can be read and filtered

| When | Then |
| --- | --- |
| Someone filters by ticket, event, role, person or time | Only matching entries are shown, in time order. |
| The ticket was dropped | Its entries can still be found by its key. |
| Nothing matches | The result says that there are no events. |
| Pull request details cannot be looked up | Entries are shown without them. |
