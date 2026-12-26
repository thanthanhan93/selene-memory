# Decisions

Owner decisions that the code alone would lead a reader to undo: kept for later, left out on purpose, tried and dropped.
One line each, current state only: when a decision changes, edit its line in the same PR.
A decision the code, spec or a standard already states does not belong here.
The ticket holds the full reason: `<bank>/work/selene-memory/backlog/done/<key>-*.md`.

## Kept on purpose

- **`autoApply` in `group.json`** (SM-25, SM-57, 2026-12-26): read and validated but has no effect. It is the switch for letting the learning run write rules without approval, kept for possible later use. SM-44 removed its wiring, so turning it on needs a code change.
- **`unit:done` ledger rows** (SM-37, 2026-12-25): dropping them saves about 70 lines but makes agy lose more reviews.

## Left out on purpose

- **Undo or reconsider in the Học tab** (SM-33, 2026-12-25): a decided line has no action there. An agent reverts it with `bank group decide` when the owner asks.
- **Masking in the Học tab** (SM-59, 2026-12-26): its text is shown as stored. The audit raised it and the owner chose not to change it.
- **Learning schedule in `bank setup`** (SM-38, 2026-12-25): `bank group schedule` installs it, because setup reruns on every update and does not know the machine's bot.
- **Log stubs, `log-sweep`, and the guards `no-nested-subagent`, `session-project-edit`, `skill-nudge` and `graphify-search-nudge`** (SM-5, 2026-12-24): not carried over from the old framework.

## Tried and dropped

- **Learning prompts in `config/defaults.json`** (SM-26, 2026-12-25): JSON strings have no line breaks, so long text is hard to read and diff. They stay in Markdown files.
