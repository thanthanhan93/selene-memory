---
name: check-pr
description: Check a lead's worker_done receipt, verify any PR before asking the owner to approve, report the result, and clean up after merge approval. Use on worker_done, before asking the owner to approve a PR, or after the owner approves a merge.
---

# Check and verify a PR

## Check the receipt

On `worker_done`, verify all three:
- the PR exists, or the lead reported a stop under `review-pr` with a branch and pinned head (a pushed branch after round 2 `CHANGES`);
- `bank ledger` holds an independent review verdict, when the ticket or the playbook requires an independent reviewer;
- the session log exists.

Incomplete: ask the same lead for the missing receipt details.
Complete and stopped under `review-pr`: report the PR or branch, open findings, and the lead's `Knowledge:` line to the owner.
Do not treat the PR as ready or move the ticket to `review` on that receipt.
Complete with a PR and no stop: move the ticket to `review`, do `Verify the PR`, and add the lead's `Knowledge:` line to that report.

## Verify the PR

Every PR, small ones included, gets one check by an agent that did not write it before you ask the owner to approve it.
Load the `review-pr` skill.

- A lead's PR: run `git fetch`; if `origin/<default-branch>` moved, have the lead merge it and rerun the full suite and CI first.
- A lead's PR: check the PR yourself, also when the lead hired a reviewer.
- A PR you wrote: hire a reviewer following `review-pr`, including the checks below.
- Check steps:
  - Run changed code as its user would, on a temp `HOME` when it writes outside the repo.
  - Follow changed text as its reader would.
  - For deleted files: search the repo for what still needs them.
- Findings on a lead's PR: write them on the ticket, then tell the lead to read them there.

## Report to the owner

Report the PR, the result, each finding still open, and whether commits were added after the check.

## Resume a stopped fix attempt

Load `review-pr` before sending more fixes to a lead stopped under that skill.
Record the owner's approval for a new attempt and the agreed fixes on the ticket before handing the work back.

## After the owner approves the merge

Merge that PR, then run `bank backlog sync` and `git worktree remove`.
