# Context

## 1. Purpose and scope

Context gives each agent the rules that apply to its work at the start of its session, so the owner does not have to repeat them.

This page covers what a session receives, what it must look up itself, and what happens when something is missing or too long.
[Data model](data-model.md) defines the files named here, and [Sessions](sessions.md) covers how full a session may get.

## 2. What each session receives

| | Main session | Dispatched worker | Subagent |
| --- | --- | --- | --- |
| Who it is | A session the owner talks to, a bot, or a lead the owner started | A session Orca started for a task | A helper inside another session |
| `me.md` | All of it | Without Replies and Decisions | Without Replies and Decisions |
| The group's guide | Yes | Yes | Yes |
| The group's inbox lines, as "Said today" | Yes | No | No |
| The group protocol: how to use the bank | Yes | No | No |
| Its read limit | No | When it is a helper | Yes |

Setup also gives Claude and agy the general instructions, and each tool the list of models. The tool loads them by itself.

A lead whose task was already dispatched when its session started begins as a worker.
When it takes its ticket, it also receives the group protocol, the two missing parts of `me.md` and the inbox lines.
A lead whose terminal was opened before its task was handed over begins as a main session.
Every lead then receives the model for each helper role.

### What a session looks up itself

| Record | When the agent reads it |
| --- | --- |
| Topic page | When it meets the situation the guide names |
| `overview.md` and `decisions.md` | Before it reviews or changes that repo |
| Knowledge notes | Before it guesses about a system, table or tool, through [search](knowledge.md) |
| A protocol file | When the group protocol names it for the step at hand |
| Tickets and logs | When it takes over or reports on work |

A lead or worker does not receive the group protocol by default, so whoever starts it puts the decisions that apply in its brief.

## 3. Constraints

These hold in every situation.

- Missing or broken context never stops a session from starting.
- A session never receives another group's guide without asking for it.
- `decisions.md` is never loaded at the start, because it would cost every session context.
- Text that was cut is marked as cut where the agent reads it.

## 4. Behavior

### The folder decides which rules apply

| When | Then |
| --- | --- |
| The folder belongs to one group | The session receives that group's guide. |
| The folder belongs to several groups, as a shared bot's home does | A main session or subagent receives the list of groups and their repos instead. It opens a group's guide before it answers about that group, and gets that group's inbox lines with it. The list is given whole even when `me.md` has to be cut. |
| The folder belongs to no group | The session receives `me.md`, and a main session also receives the group protocol. |
| A worker is started outside the repo it works on | Its brief names the group, and the worker opens that guide itself. |

### Context is given again when the session loses it

| When | Then |
| --- | --- |
| A session starts, is resumed or is cleared | It receives its context. |
| Its context was compacted, and the tool reports it | It receives its context again. |
| A rule changes while a session is running | The session keeps the old text until it receives its context again. |

### Something is missing or too long

| When | Then |
| --- | --- |
| A file does not exist | That part is left out, and the rest is given. |
| There is no bank | The session starts without Memory's context. |
| A part is longer than the tool accepts | Its end is cut and marked. When several parts share one limit, each is shortened, so none disappears. |
| `me.md` and a group's list of groups share one limit and do not fit | The list is given whole, `me.md` is cut and marked, and the mark names the `me.md` file so the agent reads the rest there. |
| All of a group's start context together is large | The [bank check](knowledge.md#check-separates-errors-from-warnings) warns. Nothing is cut for that reason. |
