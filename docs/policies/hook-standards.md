# Hook standards
Reviewers and implementers check hook and adapter changes against this file.

## Rules
1. Boundary: behaviour lives in `bin/`; an adapter only maps the host event to a `bank.mjs` call and the reply back, and its one `bin/` import is `bin/infra/detach.mjs`, the module every detached child spawns through (`structure[boundary]`, `structure[detach]`). The canonical payload and reply are Claude Code hook JSON (`docs/spec/memory/README.md` §12 Guards "4. Reply").
2. Guard first: when a declared guard can deliver the behaviour, use a guard, not a new hook; one declaration runs on every supported CLI with no harness edit.
3. Deadlines and deny:
   - the bank command's own deadline (`cfg`) is below the host deadline, and adapters hold no literal timeout or default (`structure[timeouts]`, `structure[adapter-defaults]`);
   - each check that can deny runs as its own Claude entry or its own parallel adapter call, never behind another check;
   - a reply never says `allow`.
4. Hot path and verification:
   - hot-path commands (named in `hooks/hooks.json` or spawned by an adapter under `adapters/`) import nothing cold (`structure[hotpath]`);
   - `context` always exits 0, except when `config/defaults.json` is missing or unparsable (broken checkout: `bin/infra/config.mjs` throws on the first `cfg()` call, which `bin/infra/roots.mjs` makes at import).
