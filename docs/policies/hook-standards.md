# Hook standards
Reviewers and implementers check hook and adapter changes against this file.

## Rules
1. Adapter role: behaviour lives in `bin/`; an adapter only maps host events to `bank.mjs` and the reply back (canonical format: Claude Code hook JSON in `docs/spec/memory/README.md` §10 Guards "4. Reply").
2. Guard first: use a declared guard before adding a new hook, so one declaration runs on every supported CLI with no harness edit.
3. Parity: wire a new or changed hook on every supported CLI (or record `gap` or `n/a` with the reason in the PR), and record its subagent handling in the PR. Probe an unknown host event live first.
4. Deadlines and deny:
   - the `bank` command's own deadline (`cfg`) is below the host deadline, and adapters hold no literal timeout or default (recorded exception: Claude `git-guard` and `agent-isolation`);
   - every host entry with a `timeout` sets it to at least twice `timeouts.guard_dispatch_ms`;
   - each check that can deny runs as its own entry or its own parallel adapter call, never behind another check;
   - a reply never says `allow`.
5. Hot path and verification:
   - hot-path commands import nothing cold;
   - `context` exits 0 unless `config/defaults.json` is missing or unparsable;
   - adapter tests use fixtures recorded from the real CLI (`BANK_DUMP_EVENTS=<dir>`), naming any unrecorded event in the test file;
   - when changing a CLI adapter: suggest a live smoke test before merge; it runs only in the scope the owner picks.
6. Git hook chaining: setup chains fail-open and never replaces or deletes a foreign git hook.

A rule with no named test is a review item.
