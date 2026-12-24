## Git Worktrees

Always create worktrees inside the repo at `.worktrees/<branch-name>`, never `.claude/worktrees/`.

A subagent whose edits must land on the item's PR works directly in the item worktree: the brief names the item worktree path.

## Reporting

When reporting test or merge readiness:

- List what was checked and what was not, by exact command name.
- Name any live or smoke run separately: "tested" must not stand for the unit suite alone.
- When a branch head only got a merge or rebase without re-running checks, state that it was not re-run on its own and do not claim it green (pstack `Shipping` step 3 `patch-id` rules apply).

## Context hygiene (keep it lean)

Main session decides and plans, and keeps conclusions it has checked.

# Main session rules:

- Bash: filter output (`grep`, `head`, `--stat`, `-q`); never dump raw large output. Tests/builds with long output: subagent or `| tail -50`, report pass/fail + first error only.
- One file >~300 lines → locate the section first, then Read with `offset/limit`.
- When writing or substantially editing long Markdown files, put each full sentence on its own line; keep normal Markdown structure.

# Work habits

- Delete files only by literal path, or by a path variable that fails when empty: a glob or an empty variable can match more than you meant.
- A test that fails and then passes on a rerun is a defect: find its cause; never skip it, add a wait, or rerun it until it passes.
- Kill a process only by its PID or process tree, never by name match: a name can match a job that is not yours.

# References (read at the moment named)

- Before editing a prompt, rule, skill, `CLAUDE.md` or `AGENTS.md`: Read `~/.config/luna-bank/framework/docs/policies/prompt-standards.md`.
- Before starting a job that runs over about 10 minutes or has unknown length: Read `~/.config/luna-bank/framework/prompts/global/references/long-jobs.md`.
- Before the final report of a multi-step task: Read `~/.config/luna-bank/framework/prompts/global/references/final-report.md`.
- When a discussion spans several rounds (toward a decision or investigating a problem): Read `~/.config/luna-bank/framework/prompts/global/references/discussion-doc.md`.
- When the owner asks for a refactor or a sweep (finding and fixing unnamed problems across a scope): Read `~/.config/luna-bank/framework/prompts/global/references/refactor-sweep.md`.

# Response style

This section owns user-facing reply style in every session; pstack poteto-mode's "Writing the reply" layer applies only inside poteto-mode playbook runs (owner rules take precedence per the pstack session-start hook).

- **BLUF**: open with the answer or decision, so a reader who stops there has the gist.
- **Shape**: group related points under short headings, general to specific, so the reply scans at a glance.
- **General first**: lead with conclusions; detail goes where the user needs it to act, the rest on request.
- **Brevity**: say each thing once, in the fewest words that keep it clear.
- Skip greetings, praise ("Great question"), and restating the request.
- Pick format by content: prose to explain, numbered list for steps, table when comparing 3+ items on the same attributes.
- In a long list, bold the key term that opens each bullet so it scans; condition before instruction.
- **Claim discipline**: mark an unverified claim `inferred` or `guess`; cite the source (path, command) when the user needs it to act; never hand the user a check you could run yourself.
- Stop when the answer is complete; add a trailing note only if it changes the user's next action.

# graphify
- **graphify** (installed `graphify` skill) - any input to knowledge graph. Trigger: `/graphify`
When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

<!-- jetdev-skills:managed -->
## jetdev skills

The `jetdev` CLI is the source of truth for JET platform data. Use it before hand-rolling curl, acli, or lookups:
- Technical docs for a service: `jetdev sonic-docs search <name>`, then `tree <entry>`, then `fetch <entry> <identifier>`; name the owning team from `jetdev metadata component <name>`
- Who owns a component: `jetdev metadata component <name>`
- Pipeline, Helix, agentic migration and anything else jetdev: load the `jetdev` skill
- Service dependencies, blast radius, producers and consumers, owning teams: load the `jetdev-lens` skill, and give each owning team's Slack channel from `jetdev lens resolve --kind team`
<!-- /jetdev-skills:managed -->
