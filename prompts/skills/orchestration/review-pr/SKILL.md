---
name: review-pr
description: Review a PR with an independent reviewer, handle verdicts, and check head changes after approval. Use when a PR needs independent review, when round 1 returns CHANGES, when the head changes after approval, or when the owner authorizes a new fix attempt after a stop.
---

# Review a PR

- Before each review round: run `git fetch`.
- If `origin/<default-branch>` moved: the author merges it (never rebase) and runs the tests on the head to review.
- Allow at most two independent review rounds per fix attempt.
- The owner's initial authorization starts the first attempt.
- After a stop under this skill, start a new attempt with two rounds only when the owner explicitly approves more fixes.
- A new lead, session, or PR does not restart the count.

## Reviewer brief

- When the CLI does not list the native `reviewer` agent: prefix the brief with `Read ~/.config/luna-bank/framework/prompts/agents/reviewer.md and act as that role.`
- Include the worktree path.
- Include the goal in the owner's words.
- Include resolved SHAs `<base-sha>..<head-sha>` (never refs); `<base-sha>` is the newest `origin/<default-branch>` commit the branch contains, so each round covers the whole PR.

## Verdicts

- Round 1 returns `CHANGES`: the author fixes with a commit on top (never amend) and reruns the full suite and CI.
- After those fixes: hire a second independent review of the whole PR on the new head, with the round 1 findings at the end of the brief.
- Round 2 still returns `CHANGES`: stop without a third fix.
- Any review returns `REJECT`: stop immediately.
- When you stop: report the open findings and link the existing PR, if any.
  If no PR exists after round 2 returns `CHANGES`, push the branch without opening a PR.

## Head changed after approval

A verdict covers only the head it names.

- On the new head: run the full suite and CI.
- Conflict-free merge of `origin/<default-branch>` that brings in no change to a file the PR touches: skip further review.
- Any other change: run one more check on `<base-sha>..<head-sha>`, outside the two-round limit.
- That check's brief names `<approved-sha>` (the head SHA that passed) and any merge commit, and asks for conflict resolutions, overlapping files and non-merge commits since `<approved-sha>`.
- That check returns `CHANGES`, finds a blocking problem, or a later change needs review again: stop and report to the owner.
