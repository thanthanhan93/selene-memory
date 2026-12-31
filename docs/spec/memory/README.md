# Memory

Memory keeps the information that people and agents need across work sessions.
A session can end without losing the ticket, its evidence or its next step.

## Find the right page

| Page | Question it answers |
| --- | --- |
| [Knowledge and the bank](knowledge.md) | How do I find a fact again, and how is it checked and shared? |
| [Kanban](kanban.md) | What state is a ticket in, who holds it, and when does it close? |
| [Sessions](sessions.md) | What does a session leave behind, and when must it hand over? |
| [Orchestration](orchestration.md) | Who is responsible for a ticket from approval to merge? |
| [Agents and roles](agents.md) | What does each role do, and which tool runs it? |
| [Ledger](ledger.md) | What is recorded about the work? |
| [Guards](guards.md) | What is blocked, and what does an agent get told? |
| [Learning](learning.md) | How does something the owner said become a rule? |

## How the parts fit

1. A ticket in Kanban says what must be true when the work is done.
2. Orchestration gives the ticket a lead, and each agent works in a role.
3. Guards watch the work, and the ledger records its main events.
4. The session log and handoff let another session continue.
5. Kanban closes the ticket when its conditions are met.

Learning runs on its own schedule.
It reads what the owner said during this work and proposes rules for the owner to decide on.

## How to read a page

Every page states its purpose, its constraints and its behavior.
A constraint holds in every situation unless the page limits it, and a behavior table says what happens in one situation.
The part between them depends on the page: inputs and outputs, states, records, roles, responsibilities, events or watched moments.

Command syntax is in each command's help, the [code map](../../map.md) links to the code, and the [plugin spec](../plugin/README.md) covers the reader.
