# Ledger

## 1. Purpose and scope

The ledger records who did what on a ticket and when, so the owner and agents can check the history of the work.

This page covers which events are recorded and how repeated events are counted.
It does not decide a ticket's state; [Kanban](kanban.md) does.

## 2. Entries

An entry records one event in one project.

| Part | Meaning |
| --- | --- |
| Time and event | What happened and when |
| Tool, session and agent | Who did it, when known |
| Role | The role the agent held, or unknown |
| Branch and ticket | The work it belongs to, when known |
| Detail | A short description |
| Event data | What only this event has, such as a review's verdict, the reviewed range and its number of findings |

Entries are only added, except that an in-flight subagent dispatch row (and its generic `unit:done`) may be enriched in place when later tool-use details for the same hand-off arrive, while keeping one row per dispatch.

### Events

| Event | Recorded when |
| --- | --- |
| Dispatch | A helper or an Orca worker is started, or fails to start |
| Lead start | A session is told to lead a ticket |
| Unit done | A dispatched helper or worker finishes |
| Review | A reviewer gives a verdict |
| Pull request opened | An agent opens a pull request |
| Ticket change | A ticket is added, claimed, assigned, moved, closed or dropped |
| Merge | Ticket sync closes a ticket because its pull request merged |

Ticket comments, Todo changes, releasing a claim, and a waiting ticket that ticket sync moves to Ready are not recorded.
An entry can also be added by hand. The limits on this page apply to entries recorded automatically.

## 3. Constraints

These hold in every situation.

- A repeated dispatch, lead start, finished unit or review is recorded once, unless the ledger stays busy too long to check for repeats.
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
| The same dispatch is reported again | No second dispatch is recorded, so the entries count how often work was handed out. |
| A pull request opening is reported more than once | Each report can add an entry, so these entries do not count pull requests. |

### Missing information does not become a false record

| When | Then |
| --- | --- |
| A completion has no matching dispatch | No finished unit is recorded, even if the dispatch appears later. |
| A review has a verdict but no matching dispatch | The review is recorded. |
| A subagent starts without a named model | The entry says that it inherits its model. |
| The event cannot be read | Nothing is recorded, and the agent's work continues. |
| A tool does not report enough to identify the event | It is not recorded. [Setup](setup.md#3-what-works-in-each-tool) lists these gaps. |

### The history can be read and filtered

| When | Then |
| --- | --- |
| Someone filters by ticket, event, role, agent, session or time | Only matching entries are shown, in time order. |
| The ticket was dropped | Its entries can still be found by its key. |
| Nothing matches | The result says that there are no events. |
| Pull request details cannot be looked up | Entries are shown without them. |
