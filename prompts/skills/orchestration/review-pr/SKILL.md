---
name: review-pr
description: Review a PR with an independent reviewer, handle round 1 and round 2 verdicts, and check head changes after approval. Use when a PR needs independent review, when round 1 returns CHANGES, or when the head changes after approval.
---

# Review a PR

- Before each review round: run `git fetch`.
- If `origin/<default-branch>` moved: the author merges it (never rebase) and runs the tests on the head to review.
- Review limit: at most two independent review rounds on a PR.

## Reviewer brief

- When the CLI does not list the native `reviewer` agent: prefix the brief with `Read ~/.config/luna-bank/framework/prompts/agents/reviewer.md and act as that role.`
- Include the worktree path.
- Include the goal in the owner's words.
- Include resolved SHAs `<base-sha>..<head-sha>` (never refs); `<base-sha>` is the newest `origin/<default-branch>` commit the branch contains, so each round covers the whole PR.

## Verdicts

- Round 1 returns `CHANGES`: the author fixes with a commit on top (never amend) and reruns the full suite and CI.
- After those fixes: hire a second independent review of the whole PR on the new head, with the round 1 findings at the end of the brief.
- Round 2 still returns `CHANGES`: open no PR, push the branch, and report the open findings to the owner without a third fix.
- Any review returns `REJECT`: stop and report to the owner.

## Head changed after approval

A verdict covers only the head it names.

- On the new head: run the full suite and CI.
- Conflict-free merge of `origin/<default-branch>` that brings in no change to a file the PR touches: skip further review.
- Any other change: run one more check on `<base-sha>..<head-sha>`, outside the two-round limit.
- That check's brief names `<approved-sha>` (the head SHA that passed) and any merge commit, and asks for conflict resolutions, overlapping files and non-merge commits since `<approved-sha>`.
- That check returns `CHANGES`, finds a blocking problem, or a later change needs review again: stop and report to the owner.
