---
id: pull-main
behaviour: pull main in the main checkout after a PR merge
fact: gh pr merge execution
source: user order: 2026-11-05 "pull main giống 1 guard hơn vì agent hay quên khi tạo worktree hay merge"
created: 2026-11-05
event: after-tool
effect: inject
match-tool: Bash
match-command: (?:^|[;&|])\s*(?:gh|gh-axi)\s+pr\s+merge\b
---
A PR was merged. Pull main in the main checkout now (git pull --ff-only in the checkout that holds the repo's real .git) so the next worktree and bank setup start from current main; if the main checkout is dirty, diverged or on a detached HEAD, say so in one line and leave it alone.
