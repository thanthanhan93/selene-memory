# Agents and roles

## 1. Purpose and scope

Roles tell an agent what it is responsible for, so that the agent that makes a change is not the one that judges it.

This page covers what each role does, what a bot is, and how a role gets its tool and model.
[Orchestration](orchestration.md) covers how roles work together on a ticket, [Ledger](ledger.md) covers what is recorded about them, and [Guards](guards.md) covers what stops them.

## 2. Roles

A session is one run of an agent, and it holds one role for that run.

| Role | Does | Does not |
| --- | --- | --- |
| Bot | Discusses work with the owner, runs tickets, brings decisions back | Change code outside a ticket |
| Lead | Takes one ticket to a pull request that is ready to merge | Edit the ticket's code itself, or merge |
| Implementer | Changes the files its brief lists and tests the change | Redesign the plan, or edit other files |
| Reviewer | Judges whether a result meets the goal, with a verdict | Edit files |
| Researcher | Answers a question with evidence | Edit files, or choose the approach |
| Thinker | Compares approaches and recommends one | Edit files, or approve a result |

The role files in `prompts/agents/` define each helper role in full.
Pstack supplies the working method for a task, such as fixing a bug or designing a change; the role says who is responsible for it.

### Bots

A bot is a lasting assistant with a home folder in Orca.
Its home holds its instructions in `SOUL.md`, its own memory, and its own skills.

| | Managed bot | Independent bot |
| --- | --- | --- |
| Example | Persona, Locum | Orcafy, Muse, Archie |
| Purpose | Looks after a set of repos | Whatever the owner gave it |
| `SOUL.md` | A shared part that setup writes, plus the bot's own lines around it | Written with the owner; setup never touches it |
| Settings | Name, repos and preset | None |
| Shared skills | Copied by setup | Not copied |

In a managed bot, its own lines win over the shared part, except over the shared list of what a bot must never do.
Either kind can belong to one group, several groups or none. The [group](data-model.md#group-and-guide) decides which rules it receives.
A bot's own memory is about its work with the owner. A rule or fact that other agents need goes to the bank.

### Presets

A preset names the tool that runs each role. Each role then takes its model from that tool's model list.

| Preset | For |
| --- | --- |
| Cheap | Personal projects; the default |
| Company | Company projects |
| Claude-only | When the owner asks for it |

The [dispatch protocol](../../../prompts/protocol/dispatch.md) holds the full table.

## 3. Constraints

Agents must keep to these in every situation.
For subagents, Memory removes the tools that start helpers, and removes the file-editing tools from the reviewer, researcher and thinker, where the [tool supports it](setup.md#3-what-works-in-each-tool).
A helper in its own session follows these rules from its prompt alone. Memory does not block edits made through the shell, and it does not enforce the last rule.

- A reviewer, researcher or thinker never edits files.
- A helper never starts helpers of its own.
- A tool or model the owner names always wins over the preset.

## 4. Behavior

### A preset decides which tool runs each role

| When | Then |
| --- | --- |
| The owner names nothing, outside a bot | The default preset in the [dispatch protocol](../../../prompts/protocol/dispatch.md) applies. |
| A bot starts a lead | It uses the preset set for that bot. With none set, it proposes one and waits for the owner. |
| The owner names a preset | That preset decides the tool for every role. |
| The owner names a tool or model for a role | It is used for that role. |
| A preset or role points to something that does not exist | The [bank check](knowledge.md#4-behavior) reports an error. |

### Helpers work in the ticket's worktree

| When | Then |
| --- | --- |
| A helper is started for one of the roles above or for exploring, or its brief names a ticket worktree | A request for a separate worktree is removed, where the tool can make one. The rest of the request stays the same. |
| Any other helper asks for a separate worktree | The request is left alone. |
