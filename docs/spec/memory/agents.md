# Agents, roles, and guards

A bot coordinates work across sessions.
A session runs an assignment, and its role says what it is responsible for.
The bank records significant work events in the ledger and applies guards at supported agent events.

## Roles and pstack

| Role | Responsibility |
| --- | --- |
| Bot or coordinator | Tracks the ticket, assigns work, and follows up on its result. |
| Lead | Owns an assigned ticket through implementation and review. |
| Implementer | Makes the changes within the assigned scope. |
| Reviewer | Checks the result against the goal and gives a verdict. |
| Researcher | Establishes facts from evidence without editing the implementation. |
| Thinker | Works through a design or judgment question. |

Pstack provides workflows for agents to do that work, such as implementing, investigating, or reviewing a change.
The [dispatch protocol](../../../prompts/protocol/dispatch.md) maps roles to pstack needs and picks the runtime for a preset.
An explicit runtime or model choice from the owner takes precedence over the preset.

## Ledger

The ledger is a chronological record of work events by project, ticket, session, and role when known.
It records dispatch attempts, lead starts, completed dispatched units, review verdicts, pull request openings, ticket creation and state changes, and backlog merges.
The agy hook does not record pull request openings.
Ticket comments and Todo edits do not create ledger rows.
A repeated lead kickoff does not count as a second start, and a repeated completion for the same dispatch does not count as another unit.
An unmatched completion alone is not evidence that a dispatched unit finished.
A review with a verdict can be recorded even without a matching unit completion.
The same review delivered twice is recorded once; a new verdict or reviewed range is a new round.
When pull request lookup fails, existing ledger rows remain readable without the pull request details.

## Guards

A guard checks an event within its project or global scope.
A valid guard can block an action or supply context at a supported point in the session.
A guard reply never grants permission.

| Condition | Observable result |
| --- | --- |
| A guard does not match the event. | It does not fire. |
| Blocking and context guards both fire. | The action is blocked, and the reply includes the blocking messages first. |
| A declaration or check fails, or its deadline expires. | The affected guard cannot block based on that failure. Decisions already made by other guards still apply. The first reportable failure in a session can show a notice. |
| The host cannot deliver an after-tool context message from a guard. | No context appears on that host. The guard can still record that it fired. |
| The local signal cannot be written or read. | Guard counts can be incomplete. Missing counts are not evidence that no guard fired. |

Guard validation checks declarations and requires fixtures for both a fire and a pass.
Invalid or unsupported declarations do not become active just because a file exists.
See the [hook standards](../../policies/hook-standards.md) for the adapter contract.

The global guards cover busy load commands, post-merge reminders, and subagent read limits.
A post-merge reminder does not block the merge.
Subagent read limits and their warnings do not apply to the main session.

## Git and agent hooks

| Condition | Observable result |
| --- | --- |
| A command would switch the main checkout away from the default branch. | The Git hook blocks the command. |
| A push runs from a checked-out branch whose pull request has merged, and no pull request on that branch is open. | The Git hook blocks the push. If it cannot check the pull request, it allows the push. |
| A new worktree branch has no ticket claim. | The Git hook reminds the agent to claim the ticket. |
| A subagent request names an existing item worktree or calls for a role that should use the existing workspace. | The isolation hook removes the request for a separate worktree and leaves the rest of the input intact. |
