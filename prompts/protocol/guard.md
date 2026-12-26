# Guard authoring

The format of a guard folder `guards/<scope>/<id>/` holding `GUARD.md` (always), optional `check.ts` or `check.mjs` (`check.ts` is used when both exist), optional `fixtures/`. A guard checks declared behaviour at an agent event and delivers a block or context when it fires. Management: edit this repo's `guards/<scope>/<id>/` folder, then run `bank check`; `bank guard list|show` only read.

## GUARD.md

Frontmatter is the declaration; the body is the message the agent receives on fire.

```
---
id: <slug, equals the folder name, at most 60 chars>
behaviour: <the one behaviour served>
fact: <name of the fact the guard reads>
source: <witness>
created: YYYY-MM-DD
event: <one or a list: prompt-submit, before-tool, after-tool, pre-compact, subagent-start>
effect: <exactly one: block, inject>
match-tool: <tool name>            # optional; the four match keys below are the only match keys
match-path: <glob>                 # optional
match-command: <regex>             # optional
match-content: <regex>             # optional
---
<message>
```

- Required: `id`, `behaviour`, `fact`, `source`, `created`, `event`, `effect`; the lint rejects the rest of a broken declaration.
- `source` is a witness: a `user order` line or a `Lessons:`/`Failures:` line with a user quote.
- A leftover `cli:` key is ignored: one declaration runs on every CLI, and `bank check` warns about it.
- At least one `match-*` key or a `check.ts` or `check.mjs` file must be present. The `match-*` keys AND with each other; a list inside one key is any-of; an inline list splits on every comma, so a regex holding a comma goes in a YAML block list; regexes take no flags, so a multi-line command needs `(^|\n)`.
- A guard's `match-command` tests the raw command text of the tool call.

## check.ts(event, ctx) or check.mjs(event, ctx)

- `export default (event, ctx) => boolean | { fire: boolean, detail?: string }`, sync or async.
- `event` is the canonical Claude Code hook JSON; adapters normalise tool names (opencode `shell` arrives as `Bash`, `subagent` as `Agent`).
- `ctx.state.dir` is the guard's state dir (`<bank>/.cache/guard-state/<scope>/<id>`, or `<tmpdir>/bank-no-bank-cache/guard-state/<scope>/<id>` with no bank folder) or `''` when unavailable; the check keeps its own files there (counters, markers). A check that reads the bank takes the bank root as the part of `ctx.state.dir` before `/.cache/guard-state/`.
- The check decides only; the engine performs the effect. `detail` is the guard's own words, appended to the message; it may carry the fact's value (a count, a path), and is clipped to 200 chars.
- Keep the check fast: it runs in a child process with a time limit, its stdout and stderr are discarded, and any failure or timeout fails open.
- Guards live in and are read from this repo's `guards/<scope>/<id>/` folder; the bank holds only `.cache/guards` signals and `.cache/guard-state/<scope>/<id>` state. The check file and its modules import only `node:` builtins, a module of a sibling guard folder of the same scope by relative path (`../<id>/<file>.mjs`), or a `bin/infra/` module of this repo by relative path; a test file beside it loads this repo's `bin/` through the repo path.

## Stateful guard

A guard that counts or remembers keeps its files in `ctx.state.dir`, writes nothing for a session it does not apply to, and decides in its check file.
Worked example: `guards/global/tool-cap-block/` (counts attempts per subagent, appends one byte per attempt) and `guards/global/tool-cap-warn/` (claims a marker with `openSync(file, 'wx')` so it fires once); each carries its own `*.test.mjs`.
Per-type caps of that example live in one table, `tool-cap-block/caps.mjs`, which `tool-cap-warn` and `tool-call-inject` import; `BANK_TOOL_CAP_TABLE` (JSON, type to integer above 0) overrides it, used for smoke runs.

## CLI limits

One declaration runs on every CLI.
A guard that must spare a dispatched top-level worker reads `top_level_worker` on the event: the engine sets it to `true` on every CLI when the session's role is a worker.

## Effects

Two effects exist: `block` and `inject`.
A guard declares exactly one.
A guard's `event` and `effect` must form one of the six cells:

- `prompt-submit` with `block`.
- `prompt-submit` with `inject`.
- `before-tool` with `block`.
- `after-tool` with `inject`.
- `pre-compact` with `block`.
- `subagent-start` with `inject`.

`prompt-submit` is the only moment with both effects, so two guards cover it.
`bank check` reports an (event, effect) pair outside these cells as an error, and a body over 2000 chars as an error.

- `block` denies the tool call (`before-tool`) or blocks the prompt or compaction (`prompt-submit`, `pre-compact`); the message reaches the agent.
- `inject` adds the message to the agent's context.
- Several guards on one event produce one reply; on a block, every inject message is folded into the block reason; every line is prefixed with its guard id. The reply is never `allow`.

## Fixtures

`fixtures/<name>.json`: `{ "expect": "fire" | "pass", "event": { ...hook JSON... }, "env": { ...optional... } }`.

- At least one `fire` and one `pass` fixture.
- The file name must match `[a-z][a-z0-9-]*`; every `env` value is a string.
- Fixture events carry synthetic secret-shaped strings.
- A stateful check's fixtures run with a staged temporary `ctx.state.dir`.

## Commands

- `bank guard list`: one row per guard, showing behaviour, effect, counts.
- `bank guard show <id>`: the full declaration, message, witness, counts.
