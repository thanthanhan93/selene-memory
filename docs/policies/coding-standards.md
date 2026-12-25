# Coding standards
Scope: `bin/`, `tools/`, `plugin/`. Reviewers and implementers check code against this file.

## Global
- Stack: Node.js ≥22.5 (`node:path` `matchesGlob`), ESM `.mjs`.
- When code breaks a rule, fix the code or change the rule by decision; never rewrite a rule to describe the code.

## Structure

### Ownership & invariants
- One owner per invariant: a bank file format, path or regex (`.cache` root, group paths, layer list, note format, secret pattern) lives in exactly one module; everyone else imports it. No private copies (copies cause drift and shotgun surgery).
- A shared mechanism has one owner too: reading, writing, parsing or spawning for a stored format goes through that format's owner; every detached or own-process-group child in `bin/` spawns through `bin/infra/detach.mjs` (env allowlist, injectable spawn), the only file with a `detached:` property. A swallowed error is a decision: the fallback is set before the `try` (fail-open for probes and cleanup); an error that silently changes a stored-data result (a failed parse or write) is reported.

### Module & function shape
- Placement test: an answer that changes when a file format changes belongs in an entity module; one that changes when a flow changes belongs in a feature module.
- A module has one reason to change: a new function joins a module only if it shares the flow or format of its exports (placement test). Size is a signal to re-run the test, not a rule.
- A function does one step of its flow: a body made of several independent steps (a list of checks, several phases) splits into named functions, one per step, so a change to one step cannot touch another. Review item: a machine cannot judge a step.

### Imports & layering
- Imports go one way, no cycles, never upward: `bin/bank.mjs`/`bin/cmd/` (entry) -> `feature/` -> `entity/` -> `infra/`.
- A `bin/cmd/` file is a thin descriptor that imports only `feature/`; `bin/registry.mjs` owns command names, help lines and the descriptor shape; a new command is one descriptor + one domain module.
- `bin/feature/` is one folder per domain; a domain imports lower layers and the domains its DAG allows, never the `bin/feature/` root. Code two domains share moves down to `entity/`.

### Tools
A tool is a script a developer, CI or an agent runs from the checkout; the bank never loads it.
- `tools/` is a dev-only leaf: `bin/` never imports it.
- A tool imports only node builtins, packages and `bin/`, or spawns `bin/bank.mjs`.
- One folder or file per tool: `tools/<name>.mjs` or `tools/<name>/<name>.mjs`, plus its helpers, tests and fixtures.
- No tool imports another tool; shared code lives in `bin/`.
- A one-off script is not a tool: delete it after use.
- First line: `// Tool: <what>. Run: <command>. Used by: <CI | owner>.`

## Environment & config
- An environment assumption is an invariant: a tunable threshold, timeout, time window or default path/host/model is a key in `config/defaults.json`, overridable by env and read through `cfg()` (`bin/infra/config.mjs`). A literal scattered in code is a private copy.
- Timeouts and git probes: give any timeout, sleep or poll an env override from the start (fixed short values flake under CPU load); code that probes git takes a generous timeout from `gitMs()` in `bin/infra/git.mjs`.

## Contracts & checks
- Specs (`docs/spec/`): edit only when promised behaviour changes — write the spec first, then the code; a bug fix, refactor or rename edits no spec.
- Lint: CI step `Lint` in `.github/workflows/ci.yml` runs `node_modules/.bin/eslint .` and fails on any error; the rule set is the six rules in `eslint.config.mjs`.

## Comments
- Keep only: external dependency, platform or protocol rules with their source; public API doc comments; legal headers, `prettier-ignore`, and issue/RFC links.
- Fix everything else by rename, extract or type, never by a comment; review rejects trailing comments, narration and commented-out code.

## Tests
- Test what code does: output for an input, files written, exit codes, errors, and what stays unchanged after a failure (see `principle-test-behavior-not-implementation`).
- Test the structure of the prompt, guard and config files that code reads: paths exist, tables parse, names resolve, required fields are present.
- Never assert the wording of a prompt, guard message, help text or doc.
- Never copy a chosen value into a test (a model, a limit, a default, an export list). To test that code uses it, set a fixture value and check the result.
- A format that another program reads is behaviour: assert hook JSON, exit codes, and the reply format a parser accepts.
- When a prompt changes, judge its quality by a run on recorded input with the real model, outside the test suite. It costs money, so the owner decides when it runs.
- A test that compares with an older version names, in its first comment, when it can be deleted.
- No literal dependency versions or dates, and no network.
- Dynamic dates: compare dates using `today()` from `bin/infra/time.mjs`, never a UTC `toISOString()` slice (production writes local dates, so UTC-sliced expectations fail between UTC and local midnight).
- Timeouts: no bare sleeps or wall-clock asserts; give timeout, sleep and poll values an env override and use it in tests (`BANK_GIT_TIMEOUT_MS`, `BANK_LOCK_STALE_MS`, ...).
- Real processes: a `*.test.mjs` starts a child with `spawn`/`fork` only through `spawnProc` (`bin/testkit/proc.mjs`: temp HOME and MEMORY_BANK, group kill at test end, `done` instead of a deadline); `spawnSync`, `execFileSync`, `execFile`, `run` and `spawnBank` from `bin/testkit.mjs` stay allowed.
- Every test run uses a temp HOME and a temp MEMORY_BANK, never the real `~/bank`.
- Fixtures: synthetic text only, no text from the real bank; when a fixture cites evidence, stage the evidence in the fixture.

## Design philosophy
- Redesign from first principles: when a new requirement makes a foundational assumption false, do not bolt it on. Redesign as if the requirement had been there from the start, propagate through every reference (types, docs, examples, rationale), and deliver as small incremental diffs.
- Boundary: an assumption is false when the requirement forces edits across several modules, or when one invariant ends up with more than one owner (see "Ownership & invariants"). Then redesign; otherwise small change.
- Review: reject a diff that adds a dependency edge or a private copy of an invariant only to avoid touching the existing design.

## Architecture (as built)
Layers are folders under `bin/`: `cmd/`, `feature/`, `entity/`, `infra/`, and `testkit/` (test helpers).
The import direction is `cmd/` -> `feature/` -> `entity/` -> `infra/` (with no cycles, no forbidden imports from `tools/` or `plugin/`, and only allowed cross-domain `feature/` edges), enforced together with unused/test-only export checks by `bin/layers.test.mjs`.
- `bin/cmd/`: thin descriptors for `context`, `group`, `search`, `check`, `sync`, `backlog`, `ledger`, `ledger-hook`, `role-register`, `git-guard`, `agent-isolation`.
- `bin/feature/`: one folder per domain: `session/` (`context.mjs`, `role-register.mjs`), `setup/` (`setup.mjs`, `uninstall.mjs`), `group/` (`group.mjs`, `learn.mjs`, `learn-model.mjs`, `learn-apply.mjs`), `bank/` (`search.mjs`, `check.mjs`, `sync.mjs`), `work/` (`backlog.mjs`, `backlog-sync.mjs`, `ledger.mjs`, `ledger-hook.mjs`, `worker-state.mjs`), `guard/` (`git-guard.mjs`, `agent-isolation.mjs`).
- `bin/entity/`: `action-ledger.mjs`, `backlog.mjs`, `bot.mjs`, `cache.mjs`, `group-memory.mjs`, `layers.mjs`, `learn-cursor.mjs`, `note.mjs`, `owner-messages.mjs`, `project.mjs`, `role-map.mjs`.
- `bin/infra/`: `bg.mjs`, `config.mjs`, `detach.mjs`, `frontmatter.mjs`, `fs.mjs`, `gh.mjs`, `git.mjs`, `hook.mjs`, `lock.mjs`, `orca.mjs`, `roots.mjs`, `secrets.mjs`, `shell-parse.mjs`, `stdin.mjs`, `time.mjs`, `util.mjs`.
- `bin/testkit.mjs` and `bin/testkit/proc.mjs`: test helpers.
- `tools/`: dev-only scripts such as `test-run.mjs`, `compare-poc-context.mjs` and `compare-poc-backlog.mjs`.
- `plugin/`: the Orca plugin (`orca-plugin.json`, `worker.mjs`, `lib/*.mjs` one module per job, `ui/` for the tab, `*.test.mjs`, `README.md` on loading it and on the handlers). The worker reads files only under `groups/` and `knowledge/` for the Bank view, changes a ticket only through `bank backlog status`, and imports `bin/entity` and `bin/infra` and holds no second parser of a bank file; nothing in `bin/` imports `plugin/`.
