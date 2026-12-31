# Setup and tools

## 1. Purpose and scope

Setup connects Claude Code, OpenCode, agy and Orca bots to Memory on one machine, so that every session works by the same rules whichever tool runs it.

This page covers installing, updating and removing Memory, how the tools differ, and the limits the owner chose.
The [README](../../../README.md) lists every file and link that setup writes.

## 2. What an installation consists of

An installation normally uses the framework's main checkout.

| Part | What it gives |
| --- | --- |
| The bank | The folder that holds the owner's data; created when there is none |
| The `bank` command | Access to Memory from any folder |
| Global instructions | The same general instructions in Claude and agy |
| Skills, commands and helper roles | The same ones in each tool, in the form that tool reads |
| Event connections | Let Memory give context, run guards and record events while an agent works |
| Pstack and its model list | The working methods, and which model each role uses |
| Bot instructions | The shared part of each managed bot's `SOUL.md`, and its shared skills |

The learning schedule is installed separately, because setup does not know which bot should run it.

## 3. What works in each tool

This table is the only place in the Memory spec that lists differences between tools.

| Behavior | Claude Code | OpenCode | agy |
| --- | --- | --- | --- |
| Context at the start of a session | Yes | Yes | Yes |
| Context again after compaction | Yes | Yes | Not confirmed |
| A guard blocks a prompt or a tool | Yes | Yes | Yes |
| A guard's message after a tool runs is shown | Yes | Yes | No |
| A guard blocks compaction | Yes | No | No |
| A session over its limit is told again with each prompt | Yes | No | Yes |
| A stop is blocked once to ask for a handoff | Yes | No | Yes |
| An opened pull request is recorded in the ledger | Yes | Yes | No |
| A helper's request for a separate worktree is removed | Yes | Not applicable | Not applicable |
| Editing tools are removed from reviewers, researchers and thinkers | Yes | Yes | Yes |

A role started in its own Orca session, rather than as a subagent, keeps all of its tools in every CLI and follows its limits from its prompt.

## 4. Limits the owner chose

| Limit | Value |
| --- | --- |
| Context at which a lead or dispatched worker must hand over, in Claude and agy | 220,000 tokens |
| The same, in OpenCode | 300,000 tokens |

Other pages say that a limit exists and what happens when it is reached.
The other values are settings, kept in `config/defaults.json`, and changing one does not change this spec.

## 5. Constraints

These hold in every situation.

- Setup never overwrites or removes a file it did not create, or a managed file that someone edited.
- Setup never changes the owner's data in the bank.
- Removing Memory never deletes the bank.
- A tool that is not installed is not an error.
- Only one setup runs at a time.

## 6. Behavior

### Setup can be run again safely

| When | Then |
| --- | --- |
| Setup runs for the first time | It creates each part and names what it created. |
| Setup runs again and nothing changed | It reports that everything is in place and changes nothing. |
| The framework has a newer version of a part | That part is updated. |
| A part was removed from the framework | The link or file that setup made for it is removed. |
| Setup is asked for a preview | It lists what it would change and changes nothing. |
| Setup runs from a worktree, to test a change | The installation uses that worktree until setup runs again from the main checkout. |
| Setup finishes | It runs the [bank check](knowledge.md#check-separates-errors-from-warnings) and shows the result. |

### A conflict is left for the owner

| When | Then |
| --- | --- |
| A file setup needs belongs to something else | It is left alone and reported as a conflict, and setup ends as failed. |
| Someone edited the shared part of a bot's `SOUL.md` | The edit is kept and shown, and setup reports a conflict. |
| A bot's settings are invalid | That bot is reported and skipped. Other bots are still updated. |

### A missing tool does not stop the others

| When | Then |
| --- | --- |
| OpenCode or agy is not installed | Setup skips it. |
| Claude's settings folder can be written, but its command is missing | Setup prints the commands for the owner to run later. |

### Changes reach sessions at different times

| When | Then |
| --- | --- |
| A rule in the bank changes | New sessions get it. Setup is not needed. |
| Memory's own code or a prompt it reads directly changes in the linked checkout | It is in effect at once. |
| A part that a tool keeps its own copy of changes, such as event connections, helper roles, model lists or bot instructions | It takes effect after the next setup. |

### Removing Memory leaves the data

| When | Then |
| --- | --- |
| Memory is removed | Its links, settings and generated files are removed from each tool. |
| A link points somewhere setup did not put it | It is left alone and reported. |
| Something is kept | The bank and the bots' instructions and skills stay, and pstack stays installed. The kept pstack and bot parts are listed. |
