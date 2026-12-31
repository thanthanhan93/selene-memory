---
name: open-pr
description: Prepare and open a PR ready for review, verify the final head and CI, and own it until merge-ready. Use when opening a PR after checks and review pass.
---

# Open a PR

- Before opening the PR: run `git fetch`.
- If `origin/<default-branch>` moved: merge it (never rebase).
- On the final head, and again whenever the head changes: run the full suite and CI.
- Head changed after the review passed: load the `review-pr` skill and follow `Head changed after approval`.
- Reviewer findings still open: list them in the PR body.
- Open the PR ready (`~/.config/luna-bank/framework/prompts/pstack/bank.md`).
- Own the PR until merge-ready (CI green, no conflict, no open thread).
