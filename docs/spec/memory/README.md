# Memory

Memory keeps the information that people and agents need across work sessions.
The bank holds shared knowledge, group rules, project tickets, and records of work.
A session can end without losing the ticket, its evidence, or its next step.

## Find the right page

| Page | Question it answers |
| --- | --- |
| [Knowledge and the bank](knowledge.md) | What can I find again, what does the bank validate, and when does it hold back a sync? |
| [Kanban](kanban.md) | Who owns a ticket, what state is it in, and when can it close? |
| [Sessions](sessions.md) | What does a session leave behind, and when does it hand over? |
| [Orchestration](orchestration.md) | How does an approved ticket get an owner, a worker, and a review? |
| [Agents, roles, and guards](agents.md) | What is each role responsible for, what does the ledger record, and when does a guard intervene? |
| [Learning](learning.md) | How does evidence become a proposal, and when can a proposal change the bank? |

## How the parts fit

The ticket says what must be true before work is done.
Orchestration assigns work and collects the result.
The session log records what a later session needs, and the ledger records work events such as dispatch and review.
Kanban closes the ticket when its finish conditions are met.
Learning uses evidence from owner messages and explicit submissions to propose changes to shared work rules.
Only an approved proposal can write a rule.

The component pages describe behavior and its failure cases.
Command syntax is in each command's help.
The [code map](../../map.md) links to implementation and tests.
The [plugin spec](../plugin/README.md) describes the reader and its controls.
