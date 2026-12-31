# Memory

Memory keeps the information that people and agents need across work sessions.
A session can end without losing the ticket, its evidence or its next step, and the owner does not have to repeat a rule once it is written down.

## Find the right page

Start with the data model. The other pages use its names.

| Page | Question it answers |
| --- | --- |
| [Data model](data-model.md) | What does Memory keep, how do the parts relate, and where does a statement belong? |
| [Context](context.md) | What does an agent know when its session starts? |
| [Knowledge and the bank](knowledge.md) | How do I find a fact again, and how is it checked and shared? |
| [Kanban](kanban.md) | What state is a ticket in, who holds it, and when does it close? |
| [Sessions](sessions.md) | What does a session leave behind, and when must it hand over? |
| [Orchestration](orchestration.md) | Who is responsible for a ticket from approval to merge? |
| [Agents and roles](agents.md) | What does each role do, and which tool runs it? |
| [Ledger](ledger.md) | What is recorded about the work? |
| [Guards](guards.md) | What is blocked, and what does an agent get told? |
| [Learning](learning.md) | How does something the owner said become a rule? |
| [Setup and tools](setup.md) | How is Memory installed, and what differs between tools? |

## How the parts fit

1. The bank holds the owner's rules, the facts and decisions about each repo, and the work.
2. When a session starts, context gives it the rules that apply to its folder.
3. A ticket in Kanban says what must be true when the work is done.
4. Orchestration gives the ticket a lead, and each agent works in a role.
5. Guards watch the work, and the ledger records its main events.
6. The session log and handoff let another session continue.
7. Kanban closes the ticket when its conditions are met.

Learning runs on its own schedule.
It reads what the owner said during this work and proposes rules for the owner to decide on.
An accepted rule goes back into the bank, and later sessions start with it.

## How to read a page

Every page states its purpose, its constraints and its behavior.
A constraint holds in every situation unless the page limits it, and a behavior table says what happens in one situation.
The part between them depends on the page: inputs and outputs, states, records, roles, responsibilities, events or watched moments.

A page says what a thing is and what happens, not how the code does it.
It changes when the behavior or the data model changes, and stays the same when only the code does.
Something several pages use is defined in the data model; something one page uses is defined there.

Command syntax is in each command's help, the [code map](../../map.md) links to the code, and the [plugin spec](../plugin/README.md) covers the reader.
