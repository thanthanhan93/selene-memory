# Learning

Learning turns evidence about how the owner wants work done into proposals for shared rules.
The owner decides whether to apply a proposal.
An ordinary learning run never writes the proposed changes to the rules.

## Collect evidence

A run reads the owner's messages from supported sessions and explicit submissions in the group inbox.
When available, the preceding agent reply supplies context for the owner's words.
Existing group and global rules, bot notes, and earlier decisions give the run a basis for comparison.
A report that quotes the owner also shows the preceding reply or identifies that none was available.
The [owner event contract](../../owner-events-contract.md) defines the evidence boundary.

A run starts after the last completed run unless the caller specifies another window.
A run restricted to a later window does not advance past the unprocessed gap.
For groups that share a bot, a message can be referred to another group.
If no group takes responsibility for the message, the report marks it uncertain.

## Evaluate and present proposals

The scan selects material worth evaluating.
The sort checks the selected material against existing rules and earlier decisions.
The [lesson rubric](../../../prompts/learn/lesson.md) is the source of the four judgment questions.
An accept recommendation requires a yes on all four questions and no outstanding evidence check.
A recommendation does not decide the proposal.
Before a proposal is stored, Learning redacts detected secrets from the quoted messages.
If the proposed text or its prior text contains a detected secret, Learning skips that proposal and warns without printing the secret.

A waiting proposal shows the exact change, where it would go, and the evidence and reason for the recommendation.
Two waiting proposals merge when they describe the same action and normalized change in the same scope.
Global rules share one scope across groups.
An existing decision is not overwritten by a merge.
A message at or before a prior rejection does not reopen the same proposed addition.
A newer message can produce a reconsideration for the owner, but it does not restore the rule automatically.

## Decide and apply

All proposals start waiting for an owner decision.
Accepting a proposal writes the approved text to its targets, all or none.
Repeating a decision does not apply the same change twice.
Rejection records that the rule was declined without writing the rule.
The bank refuses an unsafe target, a secret hit, or a target that changed in a way that prevents applying the agreed change.
If a write or commit fails after an accept attempt, the bank restores the targets and leaves the proposal waiting with a reason.
A reversal refuses to undo an accepted line if the text to be reverted has changed.
See the [plugin spec](../plugin/README.md) for what the Học screen displays and allows.

## Resume after failure

| Condition | Observable result |
| --- | --- |
| The run only processes part of its input. | It saves completed work and leaves the run unfinished. A retry skips completed messages and processes what remains. |
| An input cannot fit on its own. | The run reports that input as unprocessed. It does not silently drop it or keep retrying the unchanged input within that run. Other items can proceed. |
| A readable inbox line was processed. | The run removes that line after recording the result. Unprocessed lines and lines added during the run stay. |
| A response stays invalid after retries. | The affected batch remains unprocessed. Other batches can continue. |
| A run cannot complete because its input rule files changed. | The group reports the failure and leaves its uncommitted changes unapplied. Other groups can still run. |
| The run is a dry run. | It reports the proposed result without recording proposals or advancing progress. |
| A scheduled run fails verification. | The owner gets an error and one item that asks for attention. The run is not marked verified. |

A non-dry run produces a receipt that identifies the work recorded.
The scheduled check verifies the receipt and its referenced proposals without rejudging them.
