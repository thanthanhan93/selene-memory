---
name: map
description: Write or refresh docs/map.md, the project map for agents. Run only on /map.
disable-model-invocation: true
---

# Project map for agents

`docs/map.md` tells an agent that has not read the code where to go for a task and what it must not break.
Done when the required headings exist in the order below, every claim is verified at its source or marked `UNVERIFIED`, and every `UNVERIFIED` is listed in the final message to the user, every line passes the inclusion test, and the repo's map test (if any) passes.

## Frame

Use these headings verbatim, in this order.
b = required in every repo; r = include when the condition holds.

1. `## Start here by task` (b): table task | read first | verify. Aim for 5-12 rows. The verify cell is a real check; if none exists write "no automated check; review diff".
2. `## Mental model and main flows` (b):
   - Architecture style in one or two lines: monolith CLI, service, monorepo, event-driven, plugin.
   - Each main flow as one chain: trigger (request, event, hook, cron), entry function, functions or services on the way, what it writes or sends.
   - Flows that cross files only.
3. `## Data and storage layout` (r): required when the repo owns persisted state (DB schema, migrations, file store, external data repo). Name each store, its layout and lifecycle.
4. `## Annotated directory tree` (b): root directories and core packages, each with its responsibility and when to touch it. Skip dependencies and generated output. Monorepo: the root map lists packages; add `<pkg>/docs/map.md` only when it passes the inclusion test.
5. `## Entry points` (b): entry files and CLI dispatch in one or two lines. When a generated module catalog serves the per-module detail, point to it (the spec, its generator command, the symbol-lookup tool) and list no modules; hand-list modules only when no generator owns them.
6. `## Boundaries and conventions` (b): which module may call which and through what; naming, error handling and exit codes, test locations.
7. `## Invariants and gotchas` (b): what breaks silently and the code does not reveal. When nothing qualifies, the body is the single line "None beyond CLAUDE.md/AGENTS.md".
8. `## Docs map` (r): table folder | holds | naming, when the repo has 3+ doc kinds.

- `## Commands` (r): required only when the repo has neither `CLAUDE.md` nor `AGENTS.md`.

Other `##` headings may sit between these; keep the listed ones in order.

## Sub-maps

When one area keeps growing inside a listed section, move the per-area detail to `docs/map/<area>.md` (kebab-case topic) and leave in the main map one line per entry: the fact an agent needs first, then `→ [Area name](map/<area>.md)`. A sub-map file starts `# <Area name>`, links back `Router: [docs/map.md](../map.md)`, then holds its own `##` headings; every line passes the inclusion test. Create a sub-map only for an area an agent works in repeatedly; one-off detail stays in the main map or out.

## Inclusion test

For every line, ask: would an agent without it have to search, read 3 or more files, or guess?
If no, delete it.
Leave out:

- Leave to `ls`/`grep` anything one lookup shows (plain file listings, every helper).
- Leave implementation detail in the code.
- Link ADRs for rationale and history.
- Link the README for human install and usage.

## Writing rules

- Cite symbols (function, constant, route, table names).
- Link the spec or ADR next to the entry it explains.
- State at the top the prefix used for paths outside the repo.
- State the current fact only.
- No length limit; the inclusion test decides what stays.

## Steps

1. No `docs/map.md`: read README, manifests, entry points and top-level tree. Without README or docs, build from manifests and entry points; never invent. Write the sections per the frame.
2. Map exists: `git log -1 --format=%H -- docs/map.md docs/map/`, then `git diff --stat <sha>..HEAD` and `git status --short` for uncommitted work; update every entry naming a changed, renamed or deleted file or symbol, in the main map and each sub-map file, per the frame and the split rule.
   Then, whatever the diff shows, compare by name with the main map and every sub-map: root directories, the direct child directories of each directory the map lists, entry files and CLI commands.
   Skip a name that clearly fails the inclusion test, or that a pointer or catalog in the map covers, unless the entry for its parent directory lists the child directories by name.
   Open only the remaining mismatches: add each missing entry that passes the inclusion test, and remove each entry that is gone.
3. Verify every claim at its source: locate the symbol, read the flow, check the exit code, env var and CLI. Mark what you cannot verify `UNVERIFIED`.
4. Run the inclusion test on every line you added or changed, in the main map and any sub-map file.
5. Run the repo's map test if one exists; fix what it reports.
6. `CLAUDE.md` or `AGENTS.md` lacks a one-line pointer to `docs/map.md`: add it.
7. Show `git diff`; commit only if the user says so.