# Guards

## 1. Purpose and scope

Guards stop a known harmful action, or give an agent information at the moment it needs it.

This page covers the declared guards, the engine that runs them, and the Git guard.
The [hook standards](../../policies/hook-standards.md) cover how each tool connects to them.

## 2. What a guard is

A guard either blocks an action or adds a message for the agent, never both.

| Part | Meaning |
| --- | --- |
| Name and scope | What it is called, and whether it applies everywhere or in one project |
| Behavior and fact | The one behavior it protects, and the fact it reads to decide |
| Source | The owner's order or the past failure it comes from |
| Moment | When it looks, from the table below |
| Match | The tool, file, command or content it reacts to, or a check of its own |
| Message | What the agent is told |
| Examples | At least one case that triggers it and one that does not |

| Moment | A guard can |
| --- | --- |
| The owner sends a prompt | Block it, or add a message |
| Before a tool runs | Block it |
| After a tool runs | Add a message |
| Before the context is compacted | Block it |
| A subagent starts | Add a message |

Not every tool supports every moment; [Setup](setup.md#3-what-works-in-each-tool) lists the differences.

### Guards in use

| Guard | What it does |
| --- | --- |
| Host load | Blocks a command that keeps the machine busy without doing work, such as a busy loop or a stress tool |
| Pull after merge | After a merge command, tells the agent to update the main checkout |
| Read limit | Tells a subagent or dispatched helper how much it may read, warns it as it nears the limit, and blocks further reads at the limit |
| Git guard | Blocks two unsafe Git actions and gives one reminder, listed under Behavior. It is built in rather than declared, so the parts above do not apply to it. |

## 3. Constraints

These hold in every situation.

- A guard never gives permission for an action.
- A guard that fails never blocks an action because of that failure.
- One guard's failure never cancels another guard's decision.
- The read limit applies to subagents and to helpers dispatched into their own session. It never applies to a lead, a bot or an ordinary session.

## 4. Behavior

### A matching guard acts

| When | Then |
| --- | --- |
| The event matches a guard | The guard blocks the action or adds its message. |
| The event does not match | Nothing happens. |
| One guard blocks and another adds a message | The action is blocked. Both messages are shown, with the blocking one first. |

### A broken guard gets out of the way

| When | Then |
| --- | --- |
| A guard is invalid, crashes or takes too long | That guard is skipped. Other guards still decide. |
| Time runs out for the whole event | Decisions already made apply. Undecided guards do not block. |
| A guard reports an error for the first time in a session | The user can see one notice. |
| A guard is declared for an effect its moment does not support | It is skipped without a notice. The bank check reports it. |
| The event cannot be read | The action continues. |

### Git work stays off finished and shared branches

| When | Then |
| --- | --- |
| An agent switches the main checkout away from the default branch | The command is blocked. |
| An agent pushes from a checked-out branch whose pull request has merged, and no other one is open for it | The push is blocked. |
| The push only deletes a branch, or the pull request cannot be looked up | The push is allowed. |
| An agent creates a worktree on a new branch that has no ticket claim | The agent is reminded to create or claim a ticket. |

### A guard is tested before it is trusted

| When | Then |
| --- | --- |
| A guard is declared | It needs one example that triggers it and one that does not. |
| The declaration is invalid, or an example gives the wrong result | The [bank check](knowledge.md#4-behavior) fails and names the guard. |

### Guard activity can be reviewed

| When | Then |
| --- | --- |
| A guard runs, acts or fails | It is counted on this machine, by project and session. |
| A count cannot be written or read | The total can be too low. A missing count does not show that no guard acted. |
