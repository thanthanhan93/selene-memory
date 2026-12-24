# Hook standards
Reviewers and implementers check hook and adapter changes against this file.

## Rules
1. Boundary: behaviour lives in `bin/`; an adapter only maps the host event to a `bank.mjs` call and the reply back, and its one `bin/` import is `bin/infra/detach.mjs`, the module every detached child spawns through (`structure[boundary]`, `structure[detach]`). The canonical payload and reply are Claude Code hook JSON (`docs/spec/memory/guards.md` "4. Reply").
2. Guard first: when a declared guard can deliver the behaviour, use a guard, not a new hook; one declaration runs on every supported CLI with no harness edit.
3. Matrix: before wiring a moment and effect, read its cell in the CLI matrix; a cell the matrix leaves open (SessionStart and SessionEnd have no rows) is settled by a live probe first.
4. Parity: a new or changed hook is wired on every CLI column of `bin/adapter-parity.md` "Parity", or its parity cell says `gap` or `n/a` with the reason; the hook decides whether it runs for subagent or child sessions, and the cell records it (`structure[parity]`).
5. Deadlines and deny:
   - the bank command's own deadline (`cfg`) is below the host deadline, and adapters hold no literal timeout or default (`structure[timeouts]`, `structure[adapter-defaults]`); the Claude `git-guard` and `agent-isolation` entries, which set no `timeout`, are recorded exceptions;
   - every Claude entry with a `timeout` sets it to at least twice `timeouts.guard_dispatch_ms`, and its command records `host-killed` on SIGTERM and exits 143 (`bin/bank.mjs`, `bin/infra/host-timed.mjs`);
   - each check that can deny runs as its own Claude entry or its own parallel adapter call, never behind another check;
   - a reply never says `allow`.
6. Hot path and verification:
   - hot-path commands (named in `hooks/hooks.json` or spawned by an adapter under `adapters/`) import nothing cold (`structure[hotpath]`);
   - `context` always exits 0, except when `config/defaults.json` is missing or unparsable (broken checkout: `bin/infra/config.mjs` throws on the first `cfg()` call, which `bin/infra/roots.mjs` makes at import);
   - adapter tests use fixtures recorded from the real CLI (`BANK_DUMP_EVENTS=<dir>`, fixtures in `adapters/*/fixtures/`), never hand-built ones; an event not yet recorded is named in the test file;
   - a Live smoke (`prompts/skills/evaluation/evaluate-prompt-change/`, `references/live-smoke.md`) on each changed CLI is suggested before merge, with its estimate; it runs only in the scope the owner picks.

7. Git hook chaining: setup never replaces or deletes a foreign git hook; it chains fail-open; owner = `gitHooksStep` in `bin/feature/setup/setup.mjs`.

A rule with no named test (`bin/map.test.mjs`) is a review item.
