---
name: review-pr
description: Review a PR with an independent reviewer, verify one set of fixes, and check head changes after approval. Use when work needs independent review, the reviewer requests changes, or the approved head changes.
---

# Review a PR

- Before each review round: run `git fetch`.
- If `origin/<default-branch>` moved: the author merges it (never rebase) and runs the tests on the head to review.
- Each time work is assigned: review it after implementation, and allow one set of fixes in response.
- After a stop under this skill, wait for the owner to authorize more work.
- Work the owner authorizes after a stop is newly assigned: writing it is implementation, and its next review is a first review.
- A handoff does not grant another set of fixes.

## Reviewer brief

- When the CLI does not list the native `reviewer` agent: prefix the brief with `Read ~/.config/luna-bank/framework/prompts/agents/reviewer.md and act as that role.`
- Include the worktree path.
- Include the goal in the owner's words.
- Include resolved SHAs `<base-sha>..<head-sha>` (never refs); `<base-sha>` is the newest `origin/<default-branch>` commit the branch contains, so each round covers the whole PR.

## Verdicts

- The first review returns `CHANGES`: the author fixes once with a commit on top (never amend) and reruns the full suite and CI.
- After the fixes: hire an independent review of the whole PR on the new head. Include the first review's findings at the end of the brief.
- The recheck still returns `CHANGES`: stop without another fix. If no PR exists, push the branch without opening a PR.
- Any review returns `REJECT`: stop immediately.
- When you stop: report the open findings to the owner, through the coordinator if present. Link the PR if one exists.
- If a requirement is unclear: say what the owner needs to clarify.
- If a technical limit blocks progress: explain it briefly and give a next step if one is known.

## Head changed after approval

A verdict covers only the head it names.

- On the new head: run the full suite and CI.
- Conflict-free merge of `origin/<default-branch>` that brings in no change to a file the PR touches: skip further review.
- Any other change: run one check on `<base-sha>..<head-sha>`. This check does not grant another set of fixes.
- That check's brief names `<approved-sha>` (the head SHA that passed) and any merge commit, and asks for conflict resolutions, overlapping files and non-merge commits since `<approved-sha>`.
- That check returns `CHANGES`, finds a blocking problem, or a later change needs review again: stop and report to the owner.
