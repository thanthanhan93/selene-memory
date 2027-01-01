# Orchestration

## 1. Purpose and scope

Orchestration takes a ticket the owner has approved to a result the owner can accept, without losing track of who is responsible.

This page covers how the coordinator and lead work together on a ticket, including checking results and replacing a lead or worker.
The coordinator can be a bot or the owner's own session.
[Kanban](kanban.md) covers ticket states and closing conditions, [Agents](agents.md) defines the roles, and [Sessions](sessions.md) covers handoffs.
Orca runs the workers; this page covers only what Memory records and expects about them.
Agents follow this page through the [Kanban protocol](../../../prompts/protocol/kanban.md) and the [lead command](../../../prompts/commands/lead/SKILL.md).
Memory itself refuses a second claim, tells a session about its context limit, and marks tickets in the list. It does not block an agent that breaks another rule here.

## 2. Responsibilities

| Who | Responsible for | Hands over |
| --- | --- | --- |
| Owner | Approving the work, and approving each merge | A decision |
| Coordinator: a bot, or the owner's own session | Starting the lead, moving the ticket, answering the lead, and checking the result | A pull request ready for the owner to approve |
| Lead | One ticket: delegating the work, checking it, and opening the pull request | A completion report or a handoff |
| Helper under a lead: implementer, reviewer, researcher or thinker | One assigned part | A report to the lead |

When no coordinator runs the ticket, the session that holds the claim moves it.

## 3. Constraints

Agents must keep to these in every situation.

- Only one session moves a ticket's state. Others add comments and update its Todo.
- A ticket never has two leads at the same time.
- An agent never merges a pull request without the owner's approval.
- An independent reviewer never reviews work they wrote.
- A completion report alone never closes a ticket.

## 4. Behavior

### Work starts from a ticket that can stand alone

| When | Then |
| --- | --- |
| A ticket already covers the goal | That ticket is used instead of a new one. |
| The goal will outlive the session and has no ticket | A ticket with an intent is created before work starts. |
| A lead starts | It works in the ticket's worktree, and the ticket shows who is assigned. |
| An Orca worker owns the ticket | The ticket records its dispatch. The list finds the worker by the ticket's worktree and branch. |

### The owner settles what the ticket leaves open

| When | Then |
| --- | --- |
| The ticket, the spec and the repo's standards leave a choice open, technical design included | The lead asks before any code is written, with the options and a recommendation. Open choices are asked together. |
| Reading the code or running something gives the answer | The lead finds it and does not ask. |
| A new open choice appears while coding | The work it affects pauses until the choice is settled. |
| The ticket, the spec or a recorded owner decision already answers the lead's question | The coordinator replies with the answer and its source. |
| Nothing recorded answers it | The coordinator brings it to the owner and passes the decision to the lead. |
| The ticket says the lead decides | The lead chooses, records each choice on the ticket, and lists them in the pull request. |

### Finished work is checked before the owner is asked

| When | Then |
| --- | --- |
| The pull request opens, and a coordinator that is not a bot runs the ticket | The ticket moves to Review. The completion report is checked during Review. |
| A bot runs the ticket and the pull request opens | The ticket stays in Running until the lead's completion receipt is complete. Then the ticket moves to Review. |
| The ticket waits for merge approval | It stays in Review. |
| The lead reports completion | The report names the pull request, the version checked, the review result, open findings, and what was not checked. |
| The report is missing something | The coordinator sends it back to the same lead. |
| A review is required | Its result names what was reviewed. |

### Stopped work can be continued

| When | Then |
| --- | --- |
| The work needs an owner decision before it can continue | The ticket moves to Todo and waits on the owner. |
| A lead reaches its context limit | It writes a [ticket handoff](sessions.md#4-behavior), and the next lead starts from it. |
| A dispatched worker reaches its context limit | It sends its handoff to the coordinator, then starts no new unit while it waits. |
| A dispatched worker sends its handoff | The coordinator starts a replacement without asking the owner. |
| A lead or worker is replaced | The coordinator confirms that the old one stopped. The new one continues in the same worktree. |
| A lead or worker dies without a handoff | The ticket stays open, and its claim and worktree are kept. The ticket list marks it when it ran in Orca and the ticket is Running. |
