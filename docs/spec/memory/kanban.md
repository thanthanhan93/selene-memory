# Kanban

## 1. Purpose and scope

Kanban shows what each ticket must achieve, who holds it, and whether it is finished.
It lets the owner and agents pick up work without asking who is doing what.

Kanban covers the state of a ticket, the claim that ties it to a branch, its links to other tickets, and when it closes.
It does not assign workers or run reviews; [Orchestration](orchestration.md) covers those.
The [Kanban protocol](../../../prompts/protocol/kanban.md) says which agent moves a ticket and when.

Ticket sync is the check that looks up pull requests and moves or closes tickets.
It is separate from [bank sync](knowledge.md#sync-shares-what-is-safe), which shares the bank's files between machines.

## 2. Ticket

### What a ticket holds

| Part | Meaning | Needed |
| --- | --- | --- |
| Key | Project prefix and number | Always; given when the ticket is added |
| Title | A short name; the full sentence goes in the intent | Always |
| Kind | See below | Always |
| Status | One of the states below | Always |
| Intent | Why, and what must be true at the end | In every state except Triage |
| Assignee | The agent that holds the ticket | To enter Running |
| Waits on | One ticket, a condition, or the owner | In Todo |
| Parent | The ticket whose goal this one is part of | Optional |
| Dispatch | The Orca run that works on it | Optional |
| Cause, and whether it could have been caught | Where the fault first arose | For a fix, before it closes |
| Todo | Steps before the merge, each with a result one can check | Optional |
| Plan | Where a longer plan is kept | Optional |
| Tags | Topics | Optional |
| Notes | What an agent needs to know to work on it: evidence, settled choices, scope, and what is unconfirmed | Optional |
| Comments | Dated history that is only added to | Written as the work moves |

The [backlog protocol](../../../prompts/protocol/backlog.md) holds the file format.

### Kinds

| Kind | Ends when |
| --- | --- |
| Fix | Intended behavior works again |
| Feat | New behavior works |
| Chore | A change that affects no behavior is in place, such as documents or a cleanup |
| Decision | The decision is recorded |

### Links to other things

| Link | Meaning |
| --- | --- |
| Claim | Ties the ticket to one branch in one checkout. It ends when the ticket is released, closed or dropped. |
| Parent and child | The parent's goal is reached only when every child is done. Each child lands its own pull request. |
| Waits on | This ticket can start only after the other one, and each has its own finish line. |

### States

| State | Meaning | Needed to enter |
| --- | --- | --- |
| Triage | An idea, not yet an agreed task | Nothing |
| Todo | Waits on another ticket, a condition or the owner | An intent and what it waits on |
| Ready | Can start now | An intent, and no open ticket to wait on |
| Running | An agent is working on it | An intent, an assignee, and no open ticket to wait on |
| Review | The pull request is open, or a plan is ready, and it is being checked | An intent |
| Blocked | An obstacle stops it from finishing | An intent and a comment naming the obstacle |
| Done | Finished and kept in the finished backlog | Closed by ticket sync or by hand, never by a plain state change |

The usual path is Triage or Todo, then Ready, Running, Review and Done.
Triage, Todo and Ready follow from the intent and what the ticket waits on.
An agent, or the owner on the board, sets Running, Review and Blocked.

## 3. Constraints

These hold in every situation on one machine.

- A ticket key is never used twice, even after the ticket is dropped.
- At most one branch holds the claim on a ticket.
- A ticket enters any state other than Triage and Done only with an intent.
- A ticket is never its own parent, nor the child of one of its descendants.
- A refused change leaves the ticket as it was.
- Two writers at the same time never lose each other's change.
- Existing comments are never edited by a later change.
- Ticket sync never closes a ticket when it cannot confirm that the pull request merged.

## 4. Behavior

### One branch owns the work

| When | Then |
| --- | --- |
| A branch claims a free ticket | The ticket shows that branch as its holder. |
| The same branch claims it again | The claim succeeds and nothing changes. |
| Another branch tries to claim it | The claim is refused and names the holder. |
| Another branch tries to release, drop or close it | The action is refused unless it is forced. |

### Starting a ticket prepares everything or says what is left

| When | Then |
| --- | --- |
| The ticket can start | It gets a worktree and a claim, is assigned, and moves to Running. |
| It has no intent, waits on an open ticket, or is claimed by another branch | Nothing changes, and the reason is shown. |
| A step fails partway | The message names the failed step and what is already done. |
| Start runs again after a failure | Finished steps are kept, and the claim and assignment are not repeated. |
| The worktree or branch is already in use for something else | Start stops. It never resets or deletes them. |

### A waiting ticket becomes ready when its wait ends

| When | Then |
| --- | --- |
| The ticket it waits on is done | The next ticket sync moves it to Ready. |
| The ticket it waits on is dropped | It stays in Todo until someone changes what it waits on. |
| It waits on the owner or another condition | It stays in Todo until someone moves it. |
| Its parent changes | Its state stays the same. |

### A ticket closes only when its work is finished

| When | Then |
| --- | --- |
| A session starts in a project, or someone asks for it | Ticket sync checks that project's tickets. |
| Its pull request merged into the default branch after the claim, with no other pull request into the default branch open for the same branch, no open Todo and no open child | The next ticket sync closes it and records the merge once. |
| The pull request merged, but a Todo is open | It stays open and shows the merged pull request and the number of open Todo lines. Once they are done, the next ticket sync closes it. |
| The pull request merged, but a child ticket is open | It stays open, and ticket sync names the open children. |
| One pull request merged, but another into the default branch is open for the same branch | It stays open until that one is settled. |
| The pull request merged before the claim, or into another branch | It stays open. |
| The pull request cannot be checked | It stays open, and the list shows how old its last known state is. Ticket sync continues with other tickets. |
| A fix closes without its cause recorded | It closes with a warning. |

### Closing by hand is the agent's responsibility

| When | Then |
| --- | --- |
| An agent closes a ticket by hand | It closes even with open Todo lines. Kanban does not check that the work landed; the protocol tells the agent to check first. |
| It has open children | The action is refused unless it is forced. |

### History stays after the ticket ends

| When | Then |
| --- | --- |
| A ticket closes | Its notes and comments are kept, and its claim and wait are cleared. |
| A ticket is dropped | The ticket is deleted. The work ledger keeps a record that it was dropped. |
| A ticket with open children is dropped | The action is refused unless it is forced. |

### The list points out tickets that need attention

| When | Then |
| --- | --- |
| A ticket is Running, but no Orca worker for it is alive | The list marks it as having no live worker, also when the work runs outside Orca. |
| A ticket is Running, and its Orca lead stopped or a worker under it died | The list marks the stopped lead and counts the dead workers. |
| Orca cannot be reached | The list shows no worker marks. A missing mark does not show that a worker is alive. |
| A ticket's state disagrees with its claim, pull request or worktree | The list marks the difference and does not change the state. |
| A claim has no worktree or open pull request behind it, all children of a parent are done, or a recently closed ticket still has open Todo lines | The list names it under Cleanup. |
| A ticket has not changed for a long time | The list shows how many days it has been idle. |

### Two machines need a bank sync between them

| When | Then |
| --- | --- |
| Two machines add or claim tickets before a bank sync | Neither sees the other's change, so a key or a claim can be used twice. |
| Their changes conflict at the next bank sync | [Bank sync](knowledge.md#sync-shares-what-is-safe) stops, and someone resolves it by hand. |
