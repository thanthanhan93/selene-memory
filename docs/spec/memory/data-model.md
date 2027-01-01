# Data model

## 1. Purpose and scope

This page defines the things Memory keeps, what each one holds, and how they relate.
Read it first: the other pages use these names without explaining them again.

It defines what more than one page needs, and names the page that owns everything else.
It covers what a person or an agent can see and rely on.
It does not cover how the code stores temporary state, and the exact file templates stay in the [protocol files](../../../prompts/protocol/).

## 2. The main things

| Thing | What it is | Identified by |
| --- | --- | --- |
| Owner | The person whose preferences and decisions Memory keeps | There is one owner per bank |
| Bank | The folder that holds everything Memory keeps, as a Git repo | One bank per installation |
| Project | One repo, as the bank sees it | A fixed name in the bank, tied to the repo's remote address |
| Group | Repos and bots that share working rules | Its folder name |
| Bot | A lasting assistant that looks after a set of repos | Its home folder |
| Session | One run of an agent in Claude Code, OpenCode or agy | The tool's session id |
| Ticket | One piece of work with a finish line | A key such as `SM-99`, unique in its project |
| Rule | One line that tells agents how to work | The file and text it is written in |
| Fact | One statement about a system, with its source | The note it is written in |

### How they relate

- A group has any number of repos and bots.
- A bot can belong to several groups. Persona, for example, looks after both homelab and yenpham.
- A project can exist without a group. It still has knowledge, tickets and logs, but no shared guide.
- A ticket belongs to one project. It can have one parent ticket and can wait on one other ticket or condition.
- A session works in one folder, and that folder decides its project and group.

### How a folder finds its project

| When | Then |
| --- | --- |
| The repo has a remote, and a project has that address | The session belongs to that project, whatever the folder is called. |
| The repo has a remote that no project has yet | A new project gets the folder's name and keeps the address. If another repo already has that name, the bank check reports an error and the two are not mixed. |
| The repo has no remote | The folder name of the main checkout is the project's name. |
| The folder is a worktree | It belongs to the same project as the main checkout. |
| The folder is not in a repo | The session has no project. |

When a repo that has a remote is renamed or moved on disk:

| Part | What happens |
| --- | --- |
| Tickets, knowledge and logs | They stay with the project. |
| Claims | They still hold, and their tickets can still close. |
| Group | `group.json` lists the full path, so the path must be updated there. Until then the repo's sessions have no group guide. |

A repo without a remote starts a new project under its new folder name.

### How a folder finds its group

| When | Then |
| --- | --- |
| The folder is inside a repo of the group, or is a worktree of it | The session belongs to that group. |
| No repo matches, and the folder is inside a bot's home | The session belongs to every group that names the bot. |
| A path in `group.json` is missing on the machine reading it | That path is skipped without a message; the group still matches through its other paths. |
| Nothing matches | The session has no group. |

## 3. What the bank holds

```
bank/
  me.md                       how the owner wants work done, everywhere
  groups/<group>/
    group.json                which repos and bots belong to the group
    guide.md                  how to work in this group
    howto/<topic>.md          rules for one topic
    inbox.jsonl               what the owner said, waiting for Learning
    cases.jsonl               rules the owner rejected
  groups/learn/<day>.jsonl    proposals and decisions; a reserved name, not a group
  knowledge/<project>/
    overview.md               what the project is and where to look
    decisions.md              what the owner decided about it
    <subject>.md              facts about one subject
  knowledge/global/           facts that belong to no single project
  work/<project>/
    backlog/                  open tickets and their claims
    backlog/done/             finished tickets
    log/                      session logs
    ledger/                   what happened, by month
  .cache/                     local state
```

### Where a statement belongs

| The statement is about | It goes to | Example |
| --- | --- | --- |
| How to work, in every repo | `me.md` | Reply in Vietnamese |
| How to work, in one group | The group's `guide.md` | Wait for approval before merging |
| How to work, in one repo of a group | That repo's section in the group's `guide.md` | Run the smoke test before opening a pull request |
| How one bot works | The bot's own lines in `SOUL.md`, or its own memory | Which tickets this bot runs |
| How to work, for one topic in a group | A topic page in `howto/` | What to check before deleting a worktree |
| What the owner decided about one repo | That project's `decisions.md` | Keep `autoApply` although it has no effect today |
| What a repo is, and where to look | That project's `overview.md` | The repo's purpose, documents and related repos |
| A fact about a system the owner's repos do not build | A knowledge note | How a table in another team's system is keyed |
| How a repo the owner builds behaves | That repo's own documents | This spec |
| One piece of work | A ticket | What must be true when the work is done |
| What one session did | Its session log | The pull request it opened, and what is still open |

## 4. Rules

A repo's `AGENTS.md` wins over the group protocol and the group guide when they disagree.

### `me.md`

| | |
| --- | --- |
| Holds | How the owner wants agents to work, in every repo |
| Sections | One heading per area. Replies and Decisions are for sessions that talk to the owner; every other section is for all agents. A new rule goes under the section it is about; there is no section for new rules. |
| Changed by | An accepted Learning proposal, or an agent after the owner approves the edit |
| Reaches | Every session, whatever its repo. [Context](context.md) says which sections each kind of session gets. |

### Group and guide

A group's `group.json` holds:

| Field | Meaning |
| --- | --- |
| `repos` | Required. Full paths of the group's repos. A path may start with `~/`, which expands to the home folder of the machine that reads it. A repo used on two machines has one path for each. |
| `bots` | Required, can be empty. Full paths of the home folders of the group's bots; a path may start with `~/`, the same as in `repos`. |
| `autoApply` | Optional. Kept for a later choice to let Learning write rules without approval. It has no effect today. |

A group's `guide.md` holds an index that says when to read each topic page, then rules for all of the group's repos, then rules for one repo where needed.
Every topic page is named in the guide, because an agent finds a topic page only through it.

| | Guide | Topic page |
| --- | --- | --- |
| Changed by | An accepted proposal, or an agent when the owner changes a line | The same |
| Reaches | Every session in the group | A session that meets the situation named in the guide |

A group folder can also hold supporting files that a guide or topic page points to.
Memory shares them between machines and does not read them.

## 5. Knowledge

| Record | One per | Holds | Required |
| --- | --- | --- | --- |
| Overview | Project | Purpose, other names, repo path, documents, entry points, and related projects | Summary, source, date created |
| Decision log | Project | One line per decision in force that the code alone would mislead on: what, why, source, date | Summary, date created |
| Knowledge note | Subject | Facts about a system or tool, each with its source | Summary, date created, and a source for the note or its facts |

- Every repo has an overview. A decision log exists only once the owner has settled something about the repo.
- An overview points to where the answer is. It does not repeat the repo's documents.
- The overview can also set the project's ticket key prefix. Without one, the prefix is the initials of the project name.
- A session that a bot or coordinator started never writes `decisions.md`. It quotes the owner in its report, and whoever started it writes the decision.
- A fact that is no longer true is marked with the date and reason, and its text stays. A decision that no longer applies is edited or removed after the owner confirms.

The [repo protocol](../../../prompts/protocol/repo.md) and [knowledge protocol](../../../prompts/protocol/knowledge.md) hold the templates.

## 6. Records that one page owns

These things have their own page, which says what each one holds.

| Thing | In one line | Defined in |
| --- | --- | --- |
| Ticket and claim | A piece of work, and the branch that holds it | [Kanban](kanban.md#2-ticket) |
| Session log and handoff | What a session did, and what the next one needs | [Sessions](sessions.md#2-what-each-record-holds) |
| Ledger entry | One event in the history of the work | [Ledger](ledger.md#2-entries) |
| Inbox line, proposal and rejected rule | How something the owner said becomes a rule, or does not | [Learning](learning.md#3-outputs) |
| Bot, role and preset | Who does the work, and with which tool | [Agents](agents.md) |
| Guard | A check that blocks an action or informs the agent | [Guards](guards.md#2-what-a-guard-is) |
| Installation | What connects each tool to Memory | [Setup](setup.md) |

## 7. What is shared and what stays on one machine

| Shared through the bank's remote | Stays on this machine |
| --- | --- |
| `me.md`, groups, guides, topic pages and supporting files | Inbox lines and proposals with their decisions, because they hold the owner's own words |
| Rejected rules: the rule and the date, without the owner's own words | |
| Knowledge | Evidence, repeats, receipts and Learning's progress |
| Tickets, claims, logs and the ledger | The search index, guard counts, and which role each terminal holds |

A rule accepted or rejected on one machine therefore reaches the others, but the proposal and the words behind it do not.

## 8. Constraints

These hold in every situation.

- Each statement has one home. Another file that needs it points there.
- A topic page that no guide names is an error.
- A group with a missing or invalid `group.json` is an error, and no session is matched to it.
- Everything under `.cache/` is local, and no rule, fact or ticket exists only there.
- Two repos with different remote addresses never share a project.
