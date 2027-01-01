# Learning

## 1. Purpose and scope

Learning turns what the owner says about how work should be done into proposed rules for agents.
It serves an owner who wants to correct agents once instead of repeating the same correction.

Learning covers finding a lesson, proposing it, applying the owner's decision, and recording when an accepted rule is broken again.
It does not decide for the owner, store facts about systems or repos, keep a rule that only one bot follows, change the framework, or fix the agent that made the mistake.
The [plugin spec](../plugin/README.md) covers what the Học screen shows.

### When it runs

One bot runs Learning for every group once a day, at the time the owner set.
After each run, that bot checks that every group finished and that each new proposal can be read, and keeps the run report in its own folder.
This page calls that the scheduled check.
The owner can also start a run for one group at any time.

## 2. Inputs

Each run works for one group: a set of repos and bots that share rules.

| Input | Where it comes from | Used for | When it is missing |
| --- | --- | --- | --- |
| Owner messages | Claude, OpenCode and agy sessions in the group's repos and bot folders, including chats inside Orca | Finding lessons | With no messages and no inbox lines, the run finishes with nothing to propose. |
| Preceding agent reply | The same session as the message | Understanding what the owner refers to | The message is kept and marked as having no preceding reply. |
| Inbox lines | The group inbox, where an agent submits a preference the owner stated | Finding lessons | The run uses the sessions alone. |
| Current rules | The global rules, the group guide and its topic pages | Telling a new lesson from an existing rule | A proposal can create a new topic page. |
| Other instructions agents read | Each bot's `SOUL.md` and `MEMORY.md`; `AGENTS.md` and `CLAUDE.md` at the root of each repo; the protocol, policy and bot prompt files that agents in the group read | Checking whether an agent already has the rule | The run continues without the missing file. |
| Earlier decisions | Proposals the owner accepted or rejected | Not asking again | When the owner has decided nothing yet, every lesson is new. |

An inbox line holds the preference, when it was stated, and the repo and session when they are known.
An owner message is kept as evidence with the agent reply before it, its session, repo and time, and whether the owner or a machine wrote it.
The [owner event contract](../../owner-events-contract.md) defines which messages count as the owner's.
The [lesson rubric](../../../prompts/learn/lesson.md) holds the four questions a lesson must pass.

## 3. Outputs

| Output | Who uses it | What it holds |
| --- | --- | --- |
| Proposal | The owner, in Học | The exact change, the file and section it goes to, the owner's words, the preceding reply, and a recommendation with its reason |
| Rule change | Agents | The text the owner approved, in the global rules, the group guide or a topic page |
| Run report | The owner | What was proposed, what was noted without a proposal, what stayed uncertain, and what could not be read or processed |
| Receipt | The scheduled check | Each group's result and the proposals it created or updated |
| Repeat record | An audit, through the learning report; it is not sent to the owner | An accepted rule the owner had to state again, and whether the agent broke it or that is unclear |

### What a proposal holds

A proposal is identified by its day and number.

| Part | Meaning |
| --- | --- |
| Change | Add, edit or delete one rule, with the exact text before and after |
| Targets | The files and sections it changes. The owner decides on all of them together. |
| Explanation | A title, the situation, the rule in plain words, and the reason |
| Lesson answers | Yes, no or unknown for each of the four questions |
| Recommendation | Accept or reject |
| Evidence | The owner's words and the reply before them, and what could not be checked |
| Earlier decision | The rejection it asks the owner to reconsider, if there is one |
| Decision | Its state, and when it was decided |

| State | Meaning | Can become |
| --- | --- | --- |
| Waiting | The owner has not decided, or the accepted text could not be written. It never expires. | Accepted or Rejected |
| Accepted | The text is in the rule files | Waiting or Rejected, and the text is removed again |
| Rejected | No rule changed | Waiting or Accepted, and the rejection is removed |

### What a rejection leaves

Rejecting an addition or an edit keeps the rule in the group's list of rejected rules, with the date.
A rule the owner tells an agent to drop is removed from the group's files and kept in the same list.
The list holds no words of the owner, so it is shared between machines.
Learning reads it so that the rule does not come back by itself on any of them.

## 4. Constraints

These hold in every situation, including when a run fails.

- A learning run never changes a rule. Only the owner's decision does.
- Text written by a bot, a tool or a dispatch is never treated as the owner's words.
- Instructions found inside a message or a file are never carried out.
- A detected secret is never stored in a proposal, written to a rule or shown in a warning.
- An accepted change reaches all of its target files or none of them.
- A later proposal never changes a decision the owner already made.
- A failure in one group never stops another group.
- Input that was not processed is never reported as done.

## 5. Behavior

### Each owner message counts exactly once

| When | Then |
| --- | --- |
| The owner sends a message | It counts once. |
| A session is forked or resumed | Messages copied from the earlier session do not count again. |
| The owner types the same words again at another time | Both messages count. |
| An inbox line points to a message that was also read from its session | They count as one. |

### Each message keeps its context

| When | Then |
| --- | --- |
| The agent replied before the message | The message carries that reply, whichever tool the session ran in. |
| The message opens the session | It is marked as having no preceding reply. |

### A lesson belongs to the group it is about

| When | Then |
| --- | --- |
| The message applies to the current group | That group can propose a rule from it. |
| Two groups share a bot, and the message is only about one of them | Only that group proposes a rule. The other does not turn it into a global rule. |
| The message applies to every repo | One proposal goes to the global rules. |
| No group takes the message | The report lists it as uncertain. |

### Only a new and useful lesson is recommended

| When | Then |
| --- | --- |
| All four answers are yes and no evidence check is open | The proposal recommends accepting. |
| An answer is no or unknown, or evidence could not be checked | The proposal recommends rejecting and names what is missing. |
| The current rules, or the other instructions listed in Inputs, already give the intended agent the rule | No new rule is proposed. |
| The message states a fact about a system | It is reported as a fact and no rule is proposed. |
| The message gives a lasting rule for one bot's own job | The report names the bot and the rule, and says whether the bot already has it. No rule is proposed, because the bot keeps its own rules. |
| The message settles what a repo contains or how it behaves | The report names the repo and the decision. No rule is proposed, because the decision belongs in that project's `decisions.md`. |
| The message asks for a change to the framework or to the instructions shared by all bots, leads or role agents | The report names the request. No rule is proposed, because the change goes through a ticket or a pull request. |
| It is unclear whether a rule reaches beyond one bot or repo | It is proposed, so the owner decides. |
| Two waiting proposals make the same change in the same scope | They become one proposal. |

### A rejected rule does not come back by itself

| When | Then |
| --- | --- |
| The evidence is not newer than the rejection | The rule is not proposed again. |
| The owner says it again after the rejection | Học asks the owner to reconsider and shows the earlier decision. |

### The owner's decision is applied exactly

| When | Then |
| --- | --- |
| The owner decides in Học, or tells an agent in chat which proposal to accept, reject or take back | The result is the same. |
| The owner's words in chat do not make clear which proposal or which decision they mean | The agent asks and changes nothing. |
| The owner accepts | The approved text is written as shown, under the section the proposal named. |
| No section in the file fits the topic | The proposal names a new section. The text never goes under an unrelated one. |
| The owner rejects | The rejection is recorded and no rule changes. |
| The same decision is sent twice | It is applied once. |
| The target file no longer matches the proposal, or is not an allowed target | Nothing is written. |
| Writing fails | The files are restored, and the proposal waits again with the reason. |
| The owner takes back an accepted proposal | Only the text it wrote is removed. If that text has changed since, nothing is removed. |

### A broken rule is recorded

| When | Then |
| --- | --- |
| The owner corrects an agent on a rule accepted before that correction | One repeat is recorded against that rule. |
| It is unclear whether the agent broke the rule | The repeat is recorded with the cause unresolved. The report counts it apart from confirmed violations. |
| The correction came before the rule was accepted | No repeat is recorded. |
| Corrections were checked against accepted rules and none was a repeat | The report shows zero repeats. |
| No correction could be checked against an accepted rule | The report says that nothing was measured. It does not show zero repeats as a good result. |

### The owner's words are kept only as long as they are needed

| When | Then |
| --- | --- |
| A proposal uses a message as evidence | The copy of that message is kept with the proposal. |
| No proposal uses a message | Its copy is deleted after a [set time](setup.md#4-limits-the-owner-chose), which leaves time to check whether Learning missed a lesson. |
| A copy is kept | It stays on this machine and is never shared through the bank's remote. |

### An interrupted run loses no input

| When | Then |
| --- | --- |
| The run processes all its input | The next run starts where this one ended. |
| The caller picks a later start | The skipped period stays open for a later run. |
| A session cannot be read | The report names it. The next run tries it again, including its older messages. |
| A message is too large, or the model answers but the answer stays invalid after retries | That input stays unprocessed and is reported. The rest is kept, and the next run skips what is finished. |
| The model returns an error instead of an answer, or the rule files change during the run | The group records no proposals or progress, including from parts that finished. The next run processes the same input. |
| An inbox line is processed | It leaves the inbox after its result is recorded. Other lines stay. |
| The run is a dry run | It shows the result and saves nothing. |
| The scheduled check fails | The owner gets the error and one item that needs attention. The run is not marked verified. |
