# Pstack extension standards

Read this standard before changing a pstack extension, its installation, or an orchestration prompt that invokes pstack.

## Find the extension point

1. Read `prompts/pstack/version` and locate that version's installed `poteto-mode/SKILL.md` and relevant bundled playbook.
2. Trace when pstack loads the extension, which playbook it applies to, and which instruction owns the behavior you want to change.
3. State the outcome and the point in the run when the change must act.
4. Classify that point as a bundled playbook step, a rule in `poteto-mode/SKILL.md`, a routed skill, model configuration, or behavior outside pstack.
5. For a playbook step, use the extension contract in the installed `poteto-mode/SKILL.md` and anchor the change to the relevant bundled step.
6. If the change targets a rule outside playbook steps, verify that an extension can reach it before writing a prompt override.
7. If no supported extension point reaches the behavior, propose a pstack change or a tested adapter and state its maintenance cost.

## Keep extensions reviewable

- Explain why the chosen extension point is reached in the target run; a valid anchor alone does not prove the extension loads.
- Put one change at the point where it acts, and cite the existing owner for definitions and lifecycle rules instead of copying them.
- When a new instruction replaces old behavior, remove or replace the competing instruction.
- When two systems track the same work, name the authoritative state and the rule for resolving differences.
- Keep the reason for a structural choice in an ADR, not in the extension prompt.
- Put a step one command role runs (lead) in its `prompts/commands/<role>/SKILL.md`; bot launch and quota mechanics live in `prompts/bots/bot.md` and the shared `start-lead` skill (`prompts/bots/skills/start-lead/`).
- Extend only a playbook a bank session runs; leave a playbook a command replaces out of `extends:`.

## Verify behavior

1. Run the installed pstack `check-playbooks.mjs` for changed playbooks; it checks anchors, not behavior.
2. Suggest a Live smoke with the pinned pstack version on each CLI where the behavior must hold, with its estimate; run only the scope the owner picks, and report any CLI not tested.
