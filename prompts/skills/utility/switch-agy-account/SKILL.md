---
name: switch-agy-account
description: Switch the active Antigravity (`agy`) account when a lead or worker hits quota. Use when `orca` reports an `agy` account exhausted and another account has quota left.
---

Switch to an `agy` account with quota left:

1. Run `orca account list --json` and inspect `result.rateLimits.antigravityAccounts[].rateLimits` (`session.usedPercent` (5h) and `weekly.usedPercent`).
2. Pick the account with the lowest 5h `session.usedPercent` whose `weekly.usedPercent` is below 90 and that is not the exhausted account.
3. Run `orca account select --agent antigravity --account <id>`.
4. Run `orca account list --json` again to confirm `result.antigravity.activeAccountId`, and reselect once if it reverted: running workers keep the old account.
5. Record one item comment (`DEFAULT: switched agy account <from> to <to> (<5h/weekly usage>) - owner to confirm`).
