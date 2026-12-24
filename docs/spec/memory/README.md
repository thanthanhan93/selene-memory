# Memory: bank search, sync and check

### 5. Session log and close

**Trigger/Input**: `/log final` runs `bank log-close <file>`; a session log file `work/<p>/log/<yyyy-mm-dd>-<hhmm>-<slug>.md`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `log-close <file>` | normal | `closed: <now>` stamped once | - |
| `log-close` | no file arg, or file missing | stderr usage (`usage: bank log-close <file>`) or `file not found`, exit 0 | not closed |

### 7. Recent

**Trigger/Input**: `bank recent [--days N]`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `--days N` | normal | per project, current first, one line per log, newest open time first: open time, close state (`closed`, `curated, no close time`, or `open <age>`), slug; read-only | - |
| args | other forms, `--days` below 1 | `usage: bank recent [--days N]`, exit 2 | none |
| result | empty | `no sessions logged`, exit 0 | none |
| bank | missing | missing-bank message, exit 2 | none |

Stubs do not exist in this bank and the optional backlog `intent:` sub-line is not shown.

### 8. Search

**Trigger/Input**: `bank search <terms...> [--k N] [--fts-only|--sem-only] [--json]`, `bank search --index`; knowledge notes and Markdown under bank `docs/`; ollama at `external.ollama_host` with `external.embed_model`.
Index cache: SQLite at `<bank>/.cache/bank.db`, tables `notes(path, hash, summary)`, `fts` (FTS5), `vecs(path, chunk, model, dim, vec, head)`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| terms | normal | re-indexes changed notes; ranks BM25 and cosine lists by reciprocal rank fusion; sem-only hits under the configured minimum cosine score are dropped; k hits (default 5), each `path`, `via`, strength, summary, then a snippet line | - |
| output | other parts parse it | tab-separated columns as in `bank --help`; `# no matches` when empty; `--json` prints mode, status, results | - |
| bank doc | Markdown under `docs/` | searchable with bank-relative path and heading or filename summary; removed from results when deleted; `invalid_at` excludes it | - |
| note | `invalid_at` in frontmatter | not searchable, also when invalidated after indexing | - |
| fact line | `invalid_at:` | that line stripped; when every fact line is invalid the note is dropped | - |
| query | mixed Vietnamese and English | only English words go to FTS | - |
| ollama | down, slow, bad reply, budget `timeouts.embed_budget_ms` spent | stderr warning; FTS only; `# mode: fts-only (<reason>)`, exit 0 | - |
| `OLLAMA_HOST` | not loopback | no request sent; FTS only | note text never leaves the machine |
| embedding | stops part way | `# mode: hybrid (partial index: ...)` | next call embeds the rest |
| `--k` | not an integer ≥ 1 | stderr warning, k = 5 | - |
| terms | none usable | usage on stderr, exit 0 | - |
| cache | not writable | stderr warning; in-memory index | slower, not persisted |
| cache | corrupt or old schema | deleted and rebuilt once, warning | second failure exits 2 |
| `--index` | normal | embeds every note with no shared budget; one summary line | - |
| bank, SQLite, any | missing, cannot load, unexpected | stderr `bank: search: <msg>` or missing-bank message, exit 2 | - |

### 9. Sync

**Trigger/Input**: `bank sync [--msg <file>] [--bg]`; end events and the user; sync lock at `<bank>/.cache/sync`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| bank | normal | stages every changed file, commits with the `--msg` text or `bank: <project> <date>`, fetch, rebase with autostash when behind, push; prints `bank sync: pulled <n>, pushed <m>` or up to date | - |
| a changed file | worktree or staged content matches a secret-detection pattern; assignment values that are calls or member chains do not match, and `.html` under `work/<p>/docs/` or `docs/` is not scanned | stderr `held back <file> (possible secret <name>)`; content with the secret is not committed, and a staged secret is unstaged; a clean staged version, or a clean worktree version (or deletion) over a staged secret, is committed; others committed | the worktree file stays as it is |
| changed-path scan | `git status` or `git show :0:<path>` fails, times out, or output is cut by the buffer limit | one stderr line `bank sync: <reason>`, exit 1 | nothing staged, committed, or pushed |
| `--msg` | no path or unreadable | stderr, exit 1 | nothing committed |
| bank | not a repo, or detached HEAD | stderr, exit 1 | none |
| bank | merge in progress or unmerged paths | stderr, exit 0, nothing staged | resolved by hand |
| commit | fails (e.g. index lock) | stderr, exit 0 | changes stay; next sync retries |
| stale `.git/index.lock` | older than the configured stale window and no git process is working in the bank | removed with a stderr notice and sync proceeds | kept when a git process is active or when the probe fails, is denied, or times out; sync still exits 0 |
| concurrent `bank sync` | another sync holds the lock under `<bank>/.cache/sync` | waits up to the configured wait; if still held, prints `bank sync: another sync is running, skipped` on stderr, exits 0, and reports unpushed | changes stay for the next sync |
| remote | none | `no remote, push skipped`, exit 0 | local commit only |
| fetch | empty remote | first push of the branch | - |
| fetch, push | fails | stderr, exit 0 | commit local; the stderr line names the reason; next sync retries |
| rebase | conflict or untracked files in the way | rebase aborted, stderr names files, exit 0 | local edits restored; resolved by hand |
| autostash | apply conflict | stderr names files and stash, exit 0, no push | changes kept in the stash |
| `--bg` | normal | detached child with output discarded, returns at once | a background failure is not reported; the next foreground `bank sync` prints it |

### 10. Check

**Trigger/Input**: `bank check`.
Scope: the whole bank.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| bank | normal | `bank check: ok` or `bank check: <n> error, <m> warn`; error findings under `ERROR`, warn findings grouped under `[Summaries]`, `[Notes]`, `[Refs]`, `[Groups]`, `[Session size]`; then a `SIZE (chars)` table with one row per group showing what a main session of that group loads (the resolved `prompts/group-protocol.md`, bank `me.md`, and the group notebook: `guide.md` plus inbox entries, as `bank context` shows) and the `context.total_warn_chars` limit; plain text; exit 1 on any error, else 0 | user fixes the file |
| bank | missing | missing-bank message on stderr, exit 1 | none |
| knowledge note | missing frontmatter | error | - |
| knowledge note | missing `created` or `summary`, or missing `source` (`source` may be per-fact as `(source: ...)` in the body; an overview always requires frontmatter `source`) | error | - |
| any `.md` file under the bank | matches a secret-detection pattern | error with path:line and pattern name, never the value | - |
| any `.md` file under the bank | cannot be read | error `<path>: unreadable` | - |
| `groups/<group>/group.json` | missing or invalid: not a JSON object with string arrays `repos` and `bots` | error | - |
| `groups/<group>/guide.md` | missing | error | - |
| howto page named in `guide.md` | `howto/<name>.md` does not exist | error | - |
| `groups/<group>/howto/<name>.md` | existing page not named in `guide.md` | error | - |
| `groups/<group>/inbox.jsonl` | a non-blank line does not parse, or lacks string `text` | error with line number | - |
| `groups/<group>/cases.jsonl` | a non-blank line does not parse, or lacks string `text` and `lesson` | error with line number | - |
| `prompts/group-protocol.md` | file missing, or a `${BANK_REF}/<file>.md` it names is missing | error | - |
| `prompts/protocol/*.md` | file not named in `prompts/group-protocol.md` or `CLAUDE.md`, except `backlog.md` | error | - |
| `CLAUDE.md` | names a missing `prompts/protocol/<file>.md` | error | - |
| `prompts/pstack/version` | missing, empty, or not a bare semver | error | - |
| `prompts/protocol/dispatch.md` | missing or empty; Presets table missing or empty; a Roles row names an unknown role or a missing role file; a Roles row pstack need has no Models row; a Presets cell names an unknown role or CLI | error | - |
| `prompts/agents/*.md` | file not listed in `prompts/protocol/dispatch.md` Roles | error | - |
| `prompts/pstack/models.md` | missing or empty; Models or Effort levels table missing or empty; a row has an empty pstack role, an empty or malformed cell, or an effort suffix in a cell; an Effort levels row names an unknown CLI; a preset role's `pstack need` (or the role name when it has none, and always for `lead`) has no Models row, or that row has no model for the preset's CLI | error | - |
| `prompts/agents/*.md`, `prompts/pstack/*.md`, `prompts/protocol/dispatch.md` | a model name from the Models table appears outside the `Models` table of `prompts/pstack/models.md` | error | - |
| note `summary:` | over 80 chars | warn: `<path>: summary <n> chars`, shorten to one line | - |
| non-overview live note | over `knowledge.note_warn_chars` | warn: split into sub-subject notes | - |
| knowledge refs | line ref `file:123`, missing source path, or unknown commit | warn: reference the file only / missing path / unknown commit; invalidated notes and invalidated fact lines skipped | - |
| group session load | the resolved `prompts/group-protocol.md`, bank `me.md`, and the group notebook (`guide.md` plus inbox entries, as `bank context` shows) over `context.total_warn_chars` | warn only | - |
| `work/<p>/log/<file>` | headings not `Done:`, `Open:` in order (with optional `Handoff:` after `Open`, or the historical `Done:`, `Failures:`, `Lessons:`, `Facts:`, `Open:`), or a Markdown heading such as `## Done:` | warn under `[Log format]` | - |
| guard folder under `guards/<scope>/<id>` | declaration invalid: missing frontmatter or required field, id not the folder name, not a slug or over 60 chars, bad `created`, unknown event or effect, more than one effect, empty event or effect list, cell not routed, unknown match key, bad regex, neither match key nor `check.mjs`, non-witness `source`, empty or over-2000-char body, duplicate id across scopes, or folder with no `GUARD.md` | error | - |
| guard declaration warnings | `cli:` key present, or `pre-compact` `block` not routed on `opencode` or `agy` | warn `warn: guards/<scope>/<id>: ...` | - |
| guard fixtures | a fixture fails, is invalid, or no `fire`/`pass` fixture exists | error `guards/<scope>/<id>: fixtures failed: <names>`; exit 1 | - |

A `guide.md` names a howto page when it contains `howto/<name>.md`, or a backticked `<name>.md` on a `read ... first` pointer line, or a backticked filename that matches an existing page under `howto/`.
Every Markdown page under `groups/<group>/howto/` must be named, and every named page must exist.

### 11. Context check

**Trigger/Input**: `bank context-check` reads hook JSON on stdin; `hook_event_name` `UserPromptSubmit`, `Stop`, `PostToolUse`, `PreCompact`, `opencode`; or a payload with numeric `tokens`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| non-lead main session | context tokens at or over `context.warn_tokens` (default 200000) | warning `Context <N>k tokens. Write bank log, then ask user to run /handoff and /compact.`; `opencode` output is prefixed `context-check: ` | - |
| lead | role entry, session role or kickoff prompt (`/lead ...` or `Read .../prompts/commands/lead/SKILL.md ...`) | handoff message at or over `context.lead_handoff_tokens` (default 220000): `Context <N>k tokens, past the lead limit. HANDOFF REQUIRED. ...`; the kickoff prompt marks the session lead and writes a role entry for a valid handle | - |
| worker role | worker role entry or worker bot directory | skipped, no output | - |
| turn nudge | every `context.turn_nudge_turns` (default 10) `UserPromptSubmit`/`opencode` turns with no log under the project's `log/` newer than session start | nudge to write the bank log | - |
| `Stop` / `PostToolUse` / `opencode` | over the session's threshold | warns (or `Stop` blocks for a lead; `opencode` still counts the turn) once per session; non-lead `Stop` requires `stop_hook_active`; lead `PostToolUse` skips `agent_id` subagent calls | repeats are silent until `PreCompact` |
| `PreCompact` | normal | prints the plain-text summary instruction on stdout and resets the session's Stop/PostToolUse/opencode warning markers and transcript cutoff | - |
| transcript | Claude assistant `message.usage` or `compact_boundary` `postTokens`; agy `PLANNER_RESPONSE` `input_tokens` + `cache_read_tokens`; records older than the last `PreCompact` (`timestamp`/`created_at`) ignored | warning size read from the record | - |
| stdin / transcript | invalid JSON or non-object input, missing or unreadable transcript | prints nothing, exit 0 | - |

### 12. Guards

**Trigger/Input**: an agent hook event; `bank guard run <moment> --cli <cli>`, `bank guard list`, `bank guard show <id>`, `bank check`.

**Terms**:
- A **guard** is a declaration under this repo's `guards/<scope>/<id>/`; a guard checks declared behaviour at an agent event and delivers a block or context when it fires.
- A **moment** is `prompt-submit`, `before-tool`, `after-tool`, `pre-compact` or `subagent-start`.
- A **cell** is a supported moment and effect pair: `prompt-submit` block or inject, `before-tool` block, `after-tool` inject, `pre-compact` block, or `subagent-start` inject.
- A **signal** is a local record under `<bank>/.cache/guards/<project>` of a dispatcher heartbeat, guard run, fire or error.
- **Fail open** means the affected guard does not block the action when it cannot decide.

#### 1. Author and lint

**Trigger/Input**: an agent or owner edits guard folders; `bank check` reads declarations, fixtures and checks.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| declaration and fixtures | normal | valid declarations and their `fire` and `pass` fixtures pass validation | - |
| declaration | missing frontmatter or required field | reports validation error; check exits 1 | declaration unchanged |
| id | not the folder name, invalid slug, or too long | reports validation error | declaration unchanged |
| id | duplicated across scopes | reports validation error | declaration unchanged |
| event and effect | unsupported pair, unknown effect, or multiple effects | reports validation error | runtime skips the invalid guard at that moment |
| opencode or agy pre-compact block | declared | warns that the cell is not routed on opencode and on agy | no pre-compact check on either CLI |
| `cli` field | present | warns that it is ignored | declaration is not limited to that CLI |
| match keys | invalid regex, unknown key, or no match key and no check script | reports validation error | runtime fails that guard open |
| fixtures | missing fire case, missing pass case, invalid case, or mismatched case | reports failed fixture names | declaration unchanged; fix fixtures and rerun |

#### 2. Dispatcher entry

**Trigger/Input**: `bank guard run <moment> --cli <cli>` with canonical event JSON on stdin.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| event | normal | reads guards from the repo and selects those in global or event project scope for the moment | - |
| arguments or event | missing, invalid JSON, non-object, unsupported moment, or unsupported CLI | no guard reply; exit 0 silent | action proceeds; nothing recorded |
| dispatcher | crashes | no blocking decision from that failure | action proceeds; a crash may be logged |

#### 3. Target and decide

**Trigger/Input**: in-scope guards, event and dispatch deadline (`timeouts.guard_dispatch_ms`, check limit `timeouts.guard_check_ms`).

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| targeted guard | normal | records a run, evaluates match keys and then the optional check; a match-only guard fires on a match | - |
| declarations | no guard declared | no signal and no reply | - |
| session with declarations | first routed event | records a dispatcher heartbeat even if no guard targets that moment | - |
| guard | unreadable | records an error and skips that guard | other targeted guards can still decide |
| guard | unknown effect or invalid cell | records an error and skips that guard | other targeted guards can still decide; invalid-cell error is not included in user notice |
| guard | invalid regex | records an error and skips that guard | other targeted guards can still decide |
| match prefilter | does not match | check is not run and guard does not fire | run remains recorded |
| check | throws, exits without a valid result, or exceeds its deadline | records an error and skips that guard | other targeted guards can still decide; timed-out check is killed |
| dispatch | deadline passes | records timeout and replies with fires decided so far | undecided guards fail open; later signals are dropped |
| state directory | cannot be created | logs a diagnostic and runs the check without a state directory | check decides with empty state path |

#### 4. Reply

**Trigger/Input**: decided fires and guard or dispatcher errors for one event.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| fires | block and inject | block wins; all messages are included with block messages first, prefixed by guard id | - |
| fires | inject only | returns additional context for the moment | - |
| non-quiet guard or dispatcher error | first in session | offers a user notice in the reply and claims its notice marker after stdout accepts it | - |
| stdout | write fails | notice marker is not claimed | next event can offer that notice again |

#### 5. Record signals

**Trigger/Input**: guard or dispatcher event, project, session and current date.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| signal | normal | appends a local per-project, per-session record under `<bank>/.cache/guards/<project>`; unresolved project uses `global` | - |
| new session signal file | normal | prunes signal files older than `windows.signal_days` | - |
| bank | missing | signal is not written | counts can be lower than actual events |
| signal destination directory | missing | creates it and writes the signal | - |
| bank or signal destination | unwritable | signal is not written | counts can be lower than actual events |
| signal after dispatch answer | deadline already passed | signal is discarded | counts omit late decisions |

#### 6. Read: list, show and check

**Trigger/Input**: `bank guard list`, `bank guard show <id>`, `bank check`; declarations and local signals.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| list | normal | prints a row per guard with signal counts, last fire date and behaviour; `--scope` filters, `--json` prints one JSON row per guard | - |
| show | normal | prints declaration, message, fixture and signal counts and check source when present | - |
| show id | unknown | prints `bank: guard show: unknown guard <id>` on stderr and exits 2 | nothing shown; pick an id from `bank guard list` and retry |
| show id | ambiguous without scope | reports error and exits 2 | nothing shown; specify a valid scope and retry |
| bank | missing | reports missing bank and exits 2 | no list or detail |
| signal file or line | unreadable or malformed | skips unreadable data | counts can be incomplete |

#### 7. Kept guards

**Trigger/Input**: a hook event on one of the five kept guard folders under `guards/global/`.

| Guard | Moment and effect | Observable result | On failure |
|---|---|---|---|
| `host-load-block` | `before-tool` block | blocks a Bash command with an inline busy loop, a stress tool, or a script file (directly or through one more script) holding a busy loop; a test run or a non-loop script is allowed | command proceeds |
| `pull-main` | `after-tool` inject | injects after a Bash command runs `gh pr merge` or `gh-axi pr merge`, telling the agent to pull main in the main checkout; never blocks | command proceeds |
| `tool-call-inject` | `subagent-start` inject | tells a subagent its read-call budget from `guards/global/tool-cap-block/caps.mjs`; a main-session event does not fire | subagent starts without the message |
| `tool-cap-block` | `before-tool` block | counts read calls (`Read`, `Grep`, Bash `cat`/`grep`/`rg`) per subagent in the state dir; blocks once the count reaches the cap; non-read tools and main sessions do not count | read proceeds |
| `tool-cap-warn` | `after-tool` inject | counts read calls per subagent; injects once at 80 percent (rounded up) of the cap; main sessions do not count | no warning |

**Invariants**:
- A guard reply never grants permission; a block denies or context is injected.
- A guard check runs in a separate killable process.
- Guard matching and checks fail open for the affected guard.
- The engine reads declarations from this repo's `guards/` folder for each dispatch; the bank holds only signals and check state.
### Group learn

**Trigger/Input**: `bank group learn [--group <name>] [--dry] [--since <iso|Nd|Nh>] [--now <iso>]`; owner messages from Claude, opencode and agy transcripts, group `inbox.jsonl`, `guide.md`, `howto/*.md`, `me.md` and `cases.jsonl`; cursor at `<bank>/.cache/group-learn/<name>.json`.
The reader window starts at the cursor `lastRunAt`, else `now - group_memory.first_run_window_ms`, or at `--since` when given.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| group | normal | report on stdout under `# Group <name>`, then `Cost: $<n>`; exit 0 | - |
| run | first three counted runs (type `runs` below 3; a counted run has flagged messages or inbox items and processed all input) | guide and howto changes are marked `(proposed, not applied)`; guide and howto files are not written | - |
| run | run 4 on | guide and howto files are edited; `me.md` is never edited, its proposals appear only in the report | - |
| inbox line | processed | removed from `inbox.jsonl` after the report is built and files are written; lines added during the run stay | unprocessed or malformed lines stay with a warning; cursor not advanced |
| run | model call, scan parse, reader or concurrent guide, howto or cases change fails | no writes; inbox, guide, howto, cases and cursor stay as they were | error line, exit 1 |
| `--dry` | normal | prints diff and report; writes no file, cursor or cache dir | - |
| `--group` | unknown name, bad flag or value | usage or unknown-group message on stderr | exit 2 |
| groups dir | missing or unreadable | stderr error | exit 1 |
| groups dir entry | directory without `group.json` | ignored | - |
| run | `--group` omitted | every listed group in turn | one group failing sets exit 1 and the rest still run |
