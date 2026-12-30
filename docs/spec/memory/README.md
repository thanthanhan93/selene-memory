# Memory: bank search, sync and check

### 1. Session log, close and handoff

**Trigger/Input**: `/log final` runs `bank log-close <file>`; a session log file `work/<p>/log/<yyyy-mm-dd>-<hhmm>-<slug>.md`. `bank handoff <ticket> <log> [--project <name>] [--by <author>]`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `log-close <file>` | normal | `closed: <now>` stamped once | - |
| `log-close` | no file arg, or file missing | stderr usage (`usage: bank log-close <file>`) or `file not found`, naming `bank log-close --help`, exit 2 | not closed |
| `handoff <ticket> <log>` | valid `Handoff:` with `Settled`, `Pending`, `Next` and all local links resolving | upserts `- **Code state**` (branch, commit, worktree, uncommitted, unpushed) in `Handoff:`, posts `HANDOFF: <log>` comment on ticket, prints `HANDOFF: <log>`, exit 0 | - |
| `handoff <ticket> <log>` | uncommitted changes or unpushed commits (or no upstream with a remote) | warns on stderr, still records code state and posts comment, exit 0 | - |
| `handoff <ticket> <log>` | missing/unreadable log, missing `Handoff:`, missing required group, or broken local link | stderr reason(s), exit 2 | log untouched, no comment |
| `handoff` | bad args, unknown project or ticket, missing bank | stderr usage or missing-bank message, exit 2 | none |

### 2. Recent

**Trigger/Input**: `bank recent [--days N] [--project <name>]`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `--days N` | normal | per project, current first, one line per log, newest open time first: open time, close state (`closed`, `curated, no close time`, or `open <age>`), slug; read-only | - |
| `--project <name>` | known project | lists only logs under `work/<name>/log`; combinable with `--days N` | - |
| `--project <name>` | unknown project | `bank: recent: unknown project '<name>'` on stderr, exit 2 | none |
| args | other forms, `--days` below 1, duplicate flags | `usage: bank recent [--days N] [--project <name>]; run "bank recent --help"`, exit 2 | none |
| result | empty | `no sessions logged`, exit 0 | none |
| bank | missing | missing-bank message, exit 2 | none |

Stubs do not exist in this bank and the optional backlog `intent:` sub-line is not shown.

### 3. Search

**Trigger/Input**: `bank search <terms...> [--k N] [--fts-only|--sem-only] [--json]`, `bank search --index`; knowledge notes; ollama at `external.ollama_host` with `external.embed_model`.
Index cache: SQLite at `<bank>/.cache/bank.db`, tables `notes(path, hash, summary)`, `fts` (FTS5), `vecs(path, chunk, model, dim, vec, head)`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| terms | normal | re-indexes changed notes; ranks BM25 and cosine lists by reciprocal rank fusion; sem-only hits under the configured minimum cosine score are dropped; k hits (default 5), each `path`, `via`, strength, summary, then a snippet line | - |
| output | other parts parse it | tab-separated columns as in `bank search --help`: `path`, `via`, `cos=<n>|bm25=<n>`, `summary`, followed by `  > <snippet>`; `# no matches` when empty; `--json` prints mode, status, results | - |
| note | `invalid_at` in frontmatter | not searchable, also when invalidated after indexing | - |
| fact line | `invalid_at:` | that line stripped; when every fact line is invalid the note is dropped | - |
| query | mixed Vietnamese and English | only English words go to FTS | - |
| ollama | down, slow, bad reply, budget `timeouts.embed_budget_ms` spent | stderr warning; FTS only; `# mode: fts-only (<reason>)`, exit 0 | - |
| `OLLAMA_HOST` | not loopback | no request sent; FTS only | note text never leaves the machine |
| embedding | stops part way | `# mode: hybrid (partial index: ...)` | next call embeds the rest |
| `--k` | not an integer ≥ 1 | stderr warning, k = 5 | - |
| terms | none usable | usage on stderr naming `bank search --help`, exit 2 | - |
| cache | not writable | stderr warning; in-memory index | slower, not persisted |
| cache | corrupt or old schema | deleted and rebuilt once, warning | second failure exits 2 |
| `--index` | normal | embeds every note with no shared budget; one summary line | - |
| bank, SQLite, any | missing, cannot load, unexpected | stderr `bank: search: <msg>` or missing-bank message, exit 2 | - |

### 4. Sync

**Trigger/Input**: `bank sync [--msg <file>] [--bg]`; end events and the user; sync lock at `<bank>/.cache/sync`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| bank | normal | stages every changed file, commits with the `--msg` text or `bank: <project> <date>`, fetch, rebase with autostash when behind, push; prints `bank sync: pulled <n>, pushed <m>` or up to date | - |
| a changed file | worktree or staged content matches a secret-detection pattern; assignment values that are calls or member chains do not match | stderr `held back <file> (possible secret <name>)`; content with the secret is not committed, and a staged secret is unstaged; a clean staged version, or a clean worktree version (or deletion) over a staged secret, is committed; others committed | the worktree file stays as it is |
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

### 5. Check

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
| `groups/<group>/group.json` | missing or invalid: not a JSON object with string arrays `repos` and `bots` (`groups/learn` is skipped as a reserved folder) | error | - |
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
| guard folder under `guards/<scope>/<id>` | declaration invalid: missing frontmatter or required field, id not the folder name, not a slug or over 60 chars, bad `created`, unknown event or effect, more than one effect, empty event or effect list, cell not routed, unknown match key, bad regex, neither match key nor `check.ts`, non-witness `source`, empty or over-2000-char body, duplicate id across scopes, or folder with no `GUARD.md` | error | - |
| guard declaration warnings | `cli:` key present, or `pre-compact` `block` not routed on `opencode` or `agy` | warn `warn: guards/<scope>/<id>: ...` | - |
| guard fixtures | a fixture fails, is invalid, or no `fire`/`pass` fixture exists | error `guards/<scope>/<id>: fixtures failed: <names>`; exit 1 | - |

A `guide.md` names a howto page when it contains `howto/<name>.md`, or a backticked `<name>.md` on a `read ... first` pointer line, or a backticked filename that matches an existing page under `howto/`.
Every Markdown page under `groups/<group>/howto/` must be named, and every named page must exist.

### 6. Backlog verbs

**Trigger/Input**: `bank backlog <verb> [args] [--project p]`; the agent and dispatcher.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `add` | normal | item written by exclusive create under the project key lock with `key: <PREFIX>-<n>` (initials or overview `## Aliases` `Key prefix:`, 1 + max across open, `done/`, and `backlog:add`/`backlog:drop` ledger rows so dropped keys are never reused), `created:`, `kind:`, derived `status:`; prints the id | - |
| `add`, `status --parent` | parent lacks color | assigns an unused palette color under the project lock, including groups with open children of done parents | palette exhausted: exit 2, no new child or child unchanged |
| `add` | no `--kind`, empty or over-5-word title, bad id or over 60 chars, `--parent` not a key or id of an open or done item (or missing value), `--waits-on` invalid or without `--intent` | stderr, exit 2 | no file |
| `add` | id exists, also by a race | `<id> exists; pick another --id`, exit 2 | no file |
| `add` | derived or overview `Key prefix:` outside 2–6 uppercase letters | stderr naming `Key prefix:` in overview, exit 2 | no file |
| `tag add\|rm` | valid lowercase slug | adds or removes one tag; duplicate add and absent removal leave the item unchanged | invalid input: exit 2 |
| `tag add\|rm` | key or id shared by open and done items | a key changes only its own item file; an id names the open item, else the latest done file | unknown ref: exit 2 |
| `list` | normal | one line per open item (`- <key> <title>` when keyed, `- <id>` when unkeyed) with kind, status, waits-on, drift, flags (`gh as of <age>`, `PR <n> merged, <count> open todo(s)`, plus Orca worker flags `[lead stopped]` only when no lead is live, `[N worker dead]` (dead Orca worker children only; subagent children are not counted), `[no live worker]` on `running` items), assignee, owner, PR; `[idle <n>d]` suffix when the idle age reaches `idle.amber_days` (7); `parent:` and `blocked:` sub-lines; uncapped `Cleanup` block (idle links, parents whose children are all done, open Todo lines of items done in the configured recent-done window) | - |
| `list` | done dir unreadable | cleanup block dropped | items still listed |
| `show` | normal | bounded view: frontmatter, `# <key> <title>` (or `# <title>` without key), Intent, Parent, Plan, numbered open Todo, Notes, latest comments with an older-count line | - |
| any id verb (`show`, `status`, `assign`, `comment`, `todo`, `claim`, `release`, `drop`, `done`) | item key given (case-insensitive) | resolves key to slug before running; unknown key fails `unknown item <key>; run backlog list`, exit 2; `--waits-on` and `--parent` accept a key or full id and `--waits-on` resolves to the full id | - |
| `status` | normal | lane set per item fields; optional comment appended | - |
| `status` | `--parent <key\|id\|none>` | sets, replaces or removes (`none`) `Parent:` without changing the lane (triage included); parent assigned an unused palette color when it lacks one | self, descendant (open or done) or unknown parent: stderr, exit 2; item unchanged |
| `status` | `done`, invalid lane, missing Intent, assignee, waits-on or comment | stderr, exit 2 | item unchanged |
| `assign`, `comment` | normal / bad input | append-only comment, Notes kept / stderr, exit 2 | item unchanged |
| `todo` | normal | `--add`, `--done`, `--replace` on 1-based open lines; Notes and Comments kept | - |
| `todo` | bad index, overlap of `--done` and `--replace`, unknown flag | stderr, exit 2 | item unchanged |
| `claim` | normal, from a linked worktree or with `--branch` + `--checkout` | 3-line link written atomically; re-claim by the same branch succeeds | - |
| `claim` | main checkout without flags, detached HEAD, no git | stderr, exit 1 | not linked |
| `claim` | link held by another branch | stdout `<id> taken by <owner>`, exit 1 | other link stays |
| `start <id> --assignee <agent> [--by <author>]` | normal, run in the ticket's repo | `git fetch origin`, worktree `.worktrees/<id>` on branch `<id>` off `origin/<default-branch>`, then claim, assign and `running` through the existing claim/assign/status paths; absolute worktree path printed last | step failure: exit non-zero naming the step and what is already done |
| `start` | item unknown, without `Intent:`, waiting on an open item, or linked to another branch; `--assignee` missing | exit 2 before anything changes | item, link and git state unchanged |
| `start` | rerun after a partial or full start | finished steps kept, same path printed, no second claim or assign comment, exit 0 | existing `.worktrees/<id>` on another branch or a checked-out branch `<id>`: exit non-zero, never reset or deleted |
| `release`, `drop`, `done` | link held by another branch, no `--force` | stdout `<id> taken by <owner>`, exit 1 | unchanged |
| `drop` | open children exist, no `--force` | stdout `<id> has open children: <ids>; close them first or --force`, exit 1 | unchanged |
| `done` | normal | `status: done`, `waits-on:` cleared, Notes and Comments kept, `Done:` line, moved to `done/`, link removed, log reminder printed | - |
| `done` | `kind: fix` without `Cause:` or `catchable:` | stderr warning; still closes | - |
| `done` | `--evidence` without a path | stderr, exit 2 | not done |
| `done` | today's done file exists | `<id> already marked done`, exit 2 | item stays open |
| verb | missing, unknown or removed (`migrate-colors`, `backfill-keys`) | usage, exit 2 | files untouched |
| any verb | unknown flag (including `--flag=value`) or `--measure` | stderr naming the unknown flag, exit 2 | unchanged |
| any write | concurrent writers | every update kept, no torn file | - |
| `status`, `assign`, `comment`, `todo` | normal | every item change writes a `touched:` ISO frontmatter stamp; unknown frontmatter keys and body lines of an existing ticket are kept | - |
| bank | missing | missing-bank message, exit 2 (`sync --bg`: silent exit 0) | none |

### 7. Backlog sync

**Trigger/Input**: `bank backlog sync [--bg]`; open items with a link; `gh` in each link's checkout; the sync cache.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| linked item | landing PR merged after link time | item closed as in section 6 `done` with `Done: PR <n> merged <date>, branch <b>`; cache entry dropped; prints `moved <id>: ...`; writes one `merge` ledger row | - |
| linked item | landing PR merged and the body has open `- [ ]` Todo lines | item stays in the backlog with its link in `merged` state (flagged `PR <n> merged, <count> open todo(s)`, no `release` suggestion); cache entry dropped/updated with `openTodos`; prints `not moved <id>: PR <n> merged <date>; <count> open Todo lines left` (`backlog done` by hand still closes) | - |
| linked item | open landing PR | cache records OPEN, PR number and CI state | - |
| linked item | PR merged before link time, or into a non-default base | not closed | - |
| `todo` item | its `waits-on:` item is done | lane derived again, `waits-on:` cleared, prints `<id>: todo -> <lane>` | - |
| merged `kind: fix` | no `Cause:` or `catchable:` | warning line | still closes |
| item | no link | cache entry removed | lists open |
| link | checkout missing or legacy link | no `gh` call | drift shown |
| `gh` | missing, error, timeout, bad JSON | nothing moved; entry kept with `gh` failed | flag `gh as of <age>` in `list` |
| done file | already exists | no second move | item stays open |
| one item | throws | stderr names the id; exit 0 | other items go on |
| cache | write fails | stderr line, exit 0 | old cache read next time |
| project | none | one stderr line, exit 0 | none |
| `--bg` | normal | returns before `gh` finishes; child output discarded | user sees moves in the next `list` |

### 8. Ledger, roles and hooks

**Trigger/Input**: `bank ledger [filters] | ledger add`, hook JSON on stdin; per-project `work/<p>/ledger/<YYYY-MM>.jsonl`; role map and session caches under `<bank>/.cache`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `bank ledger` | normal | prints matching rows in time order (`t`, cli, session prefix, actor, role, item, action, detail), joining a `commit` row's PR from `gh` | `gh` fails: rows print without the PR |
| `bank ledger` | filters | `--item <id\|key>` (keys resolve via open/done items, falling back for dropped tickets to exact id, `meta.key`, or `<key>-` prefix), `--action <action>`, `--role <role>`, `--since <YYYY-MM-DD\|Nd\|ISO>`, `--actor`, `--session <prefix>`, `--project`; default project from cwd repo else session project list; empty prints `no ledger events` | invalid flag or `--since`: stderr, exit 2; missing bank or no project: exit 2 |
| `bank ledger add` | normal | appends one row with action, item, detail, branch, cli, session, actor, role from flags or env and role map | invalid flags, missing action, outside a git repo with no `--project`, or invalid project name: stderr naming `bank ledger --help`, exit 2; missing bank: silent exit 0, nothing written |
| `bank ledger-hook` | hook JSON | records kept rows: `dispatch` (subagent Agent/SubagentStart, orca worker-start, failed worker-start), `lead` (UserPromptSubmit kickoff prompt on Claude, opencode and agy), `unit:done`, `review`, `pr:open` (when run outside a git repo, `pr:open` uses the repo name from the GitHub PR URL; agy `PostToolUse` carries no command stdout and its transcript `GENERIC` records carry no `tool_name` or `call_id` to reliably pair with `run_command`, so no `pr:open` row is recorded for agy); writes the role-map spawning marker on PreToolUse worker-start; a failing dispatch stage is recorded from PostToolUseFailure | empty or invalid stdin: silent exit 0 |
| `lead` | UserPromptSubmit kickoff prompt (`/lead <id>` or `Read .../prompts/commands/lead/SKILL.md ...`) on Claude, opencode and agy | writes one `lead` row with action `lead`, cli, actor terminal handle (event actor, else `ORCA_TERMINAL_HANDLE`, else session handle), session (event `session_id` or `conversationId`), role `lead`, item ticket from `dispatchItem` (branch claim, exact item id or key such as `SM-37`), detail `via=prompt` and `meta.via: prompt`; writes a role-map entry with role `lead` and the item when a valid terminal handle exists (preserving an existing item when none resolves) and marks the session lead; one row per project+cli+session or project+actor: repeated kickoff, a follow-up dispatch to the same session or terminal, and a seen worker-start (`dispatch` row plus role entry, which writes no `lead` row) add no second | - |
| `dispatch` | subagent without a model | records model `inherit` in detail and `meta.model`; a model on the event (Claude `tool_input.model` or `tool_response.resolvedModel`) records the real model as before, with `meta.resolved_model` when resolved | - |
| `unit:done`, `review` | agy subagent role source | on SubagentStop the role comes from the child's own prompt read from its transcript (`SYSTEM_MESSAGE` message prompt) when it names a role file, taking the role it says to act as, before `agent_type` or dispatch guessing; two concurrent researcher and reviewer subagents ending in either order keep their own roles and the reviewer writes one `review` row | no role file in the prompt: falls back to `agent_type` and dispatch matching |
| `unit:done` | subagent path | written once per finished unit only when it matches a `dispatch` row (child session match, or legacy null-child_session match by parent session/actor); a repeated Stop of the same child keeps first role and item and writes no second `unit:done`; a Stop with no matching dispatch row (e.g. a Claude internal fork) writes no `unit:done` | - |
| `unit:done` | orca `worker_done` path | `--dispatch-id` must match a `dispatch` row's `meta.dispatch_id` and no earlier `unit:done` for that dispatch may exist; otherwise no `unit:done` is written, also when the dispatch row arrives later; repeated `worker_done` events add no second `unit:done` | - |
| `review` | subagent reviewer | on SubagentStop, with or without a matching dispatch row or an earlier `unit:done`, writes a `review` row with `meta.via: subagent`, child session, verdict/verdict_raw, range, findings and findings_by_kind; no VERDICT line writes no row; repeat of the child's latest verdict, verdict_raw and range writes no row; a new verdict or range is a new review round | - |
| `review` | reviewer orca `worker_done` | with a `--dispatch-id`, with or without a matching dispatch row or an earlier `unit:done`, writes a `review` row with `meta.via: orca` and `dispatch_id`; role from the role map, else the dispatch row, else the orca task spec; no VERDICT line writes no row; repeat of the dispatch's latest verdict, verdict_raw and range, or of any Stop review of the same cli+session, writes no row | - |
| `review` | reviewer as separate top-level session | on Stop for Claude, opencode and agy (no `agent_id`), role resolved from `agent_type`/`agent`/`role`, else role-map handle (`actor` or `ORCA_TERMINAL_HANDLE`), else worker-session roles, else bot cwd; a reviewer verdict writes one `review` row with `meta.via: session`, `child_session: null`, `dispatch_id: null`, session id from `session_id` or `conversationId`, message from `last_assistant_message`, item/actor from branch claim, role map and cwd; never writes `unit:done`; repeat of same verdict/verdict_raw/range on same cli+session is skipped | no VERDICT: no row |
| dropped kinds | any input | `commit` and a merge from a git hook, `log:close`, `clean:*`, `handoff:*` are never written by code in this repo; `backlog:add\|claim\|assign\|status\|done\|drop` come from the backlog verbs and `merge` only from backlog sync; `backlog comment`, `backlog todo` and `role-register` write no row | - |
| `bank role-register` | normal | registers a terminal handle's role (`lead\|bot\|dispatcher\|brainstormer\|reviewer\|implementer\|researcher\|thinker\|comment-sicko\|poteto-agent`) and optional `--item`, printing `registered <handle> as <role> (<mode>)` | bad or missing args: usage, exit 2; missing bank: exit 2 |
| `bank git-guard` | PreToolUse Bash JSON | denies `git checkout\|switch` away from main in the main checkout, denies `git push` when the branch's PR is merged and none is open, reminds on `git worktree add -b <b>` when `<b>` has no claim; prints a PreToolUse JSON envelope | invalid JSON or other tools: silent exit 0; `gh` failure allows the push |
| `bank agent-isolation` | PreToolUse Agent JSON | strips the `isolation` input for `explore` or worker roles, or when the prompt names `.worktrees/`, carrying every other input field | otherwise silent exit 0 |
### 9. Context check

**Trigger/Input**: `bank context-check` reads hook JSON on stdin; `hook_event_name` `UserPromptSubmit`, `Stop`, `PostToolUse`, `PreCompact`, `opencode`; or a payload with numeric `tokens`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| subagent call | truthy `agent_id` | skipped: no output, no mark, no Orca lookup; checked before lead and worker | - |
| lead | role entry, session role or kickoff prompt (`/lead ...` or `Read .../prompts/commands/lead/SKILL.md ...`) | handoff message at or over the CLI's `lead_handoff_tokens` (`claude` 220000, `agy` 220000, `opencode` 300000, `fallback` 220000): `Context <N>k tokens, past the lead limit. HANDOFF REQUIRED. ...`; the kickoff prompt marks the session lead and writes a role entry for a valid handle | - |
| worker | not a lead, at or over the CLI's `lead_handoff_tokens`, and Orca records an active dispatch (`orca orchestration worker-list --limit 100 --full`, following `nextCursor` pages: `dispatchStatus` `dispatched` or `pending` for a valid `ORCA_TERMINAL_HANDLE` or `ORCA_AGENT_SESSION_ID` as `structured:<id>`); a worker role entry with a handle is checked the same way | handoff message at or over the same per-CLI `lead_handoff_tokens`, on `UserPromptSubmit`, `PostToolUse`, `opencode` and `Stop` (Stop blocks): `Context <N>k tokens, past the worker limit. HANDOFF REQUIRED. ... Write a handoff file .bank-handoff.md ... orca orchestration send --type handoff ...`; warns once per session until `PreCompact`; `opencode` output is prefixed `context-check: `; a worker role entry skips the turn nudge | Orca failure or timeout: treated as ordinary, exit 0 |
| non-lead main session | no active worker, including an Orca candidate below the lead limit, over `Math.round(leadLimit * context.warn_ratio)` (default `warn_ratio` 0.85 -> 187k for `claude`/`agy`/`fallback`, 255k for `opencode`), or `BANK_CTX_WARN_TOKENS` when set | warning `Context <N>k tokens. Write bank log, then ask user to run /handoff and /compact.`; `opencode` output is prefixed `context-check: ` | - |
| pending worker | valid Orca handle or `ORCA_AGENT_SESSION_ID`, not a lead and no main role entry | below the lead limit: ordinary warning threshold, no Orca lookup; at or over the lead limit: the dispatch is checked, and a completed dispatch or failed lookup falls back to the ordinary warning | - |
| worker bot | worker bot directory without a handle, not a lead | skipped, no output | - |
| turn nudge | every `context.turn_nudge_turns` (default 10) `UserPromptSubmit`/`opencode` turns with no log under the project's `log/` newer than session start | nudge to write the bank log; a worker role entry skips it; a lead still receives it | - |
| `Stop` / `PostToolUse` / `opencode` | over the session's threshold | warns (or `Stop` blocks for a lead or worker; `opencode` still counts the turn) once per session for its kind; non-lead non-worker `Stop` requires `stop_hook_active`; ordinary non-lead `PostToolUse` is silent; any `PostToolUse` with `agent_id` is skipped before role checks; a warning marks the session with its kind, so a completed dispatch turns ordinary and a later dispatch turns worker again | repeats are silent until `PreCompact`, or until the tokens drop below the kind's threshold |
| `PreCompact` | normal | prints the plain-text summary instruction on stdout and resets the session's warning mark, Orca dispatch cache and transcript cutoff | - |
| transcript | Claude assistant `message.usage` or `compact_boundary` `postTokens`; agy `PLANNER_RESPONSE` `input_tokens` + `cache_read_tokens`; records older than the last `PreCompact` (`timestamp`/`created_at`) ignored | warning size read from the record | - |
| stdin / transcript | invalid JSON or non-object input, missing or unreadable transcript | prints nothing, exit 0 | - |

CLI detection checks explicit `cli` (`opencode`, `claude`, `agy`), then `hook_event_name === 'opencode'`, then transcript record type (`PLANNER_RESPONSE` for `agy`, `assistant` or `compact_boundary` for `claude`), and otherwise uses `fallback`.
Lead and worker limits share one per-CLI `lead_handoff_tokens`, with precedence `BANK_CTX_LEAD_HANDOFF_TOKENS_<CLI>` > `BANK_CTX_LEAD_HANDOFF_TOKENS` > the per-CLI default (`context.lead_handoff_tokens_claude`, `context.lead_handoff_tokens_agy`, `context.lead_handoff_tokens_opencode`, or `context.lead_handoff_tokens` for `fallback`); `BANK_CTX_WARN_TOKENS` and `warn_ratio` do not affect workers.
Ordinary session warn threshold uses `BANK_CTX_WARN_TOKENS` when explicitly set, otherwise `Math.round(leadLimit * context.warn_ratio)` (`BANK_CTX_WARN_RATIO`, default `0.85`).
Orca is asked only when a candidate worker's tokens are at or over the CLI's lead limit; the answer (active, inactive, failed or timed out) is cached per session in a temp marker `bank-ctx-dispatch-<sanitized session id>` for the current turn and cleared on `UserPromptSubmit`, `Stop`, `opencode` and `PreCompact`, so repeated `PostToolUse`/tool calls in one turn do one lookup and dispatch changes are seen on the next turn; a session without `session_id` is not cached.
opencode passes top-level workers (`child: true`, `topLevel: true`, `subagent: false`) to `context-check` on `execute.after` (including failed tools and results without `content`), `session.execution.succeeded` and `session.compaction.ended`; on a server it passes the session's terminal handle, or the process's `ORCA_AGENT_SESSION_ID` only for the first top-level session that owns it; real subagents (`subagent: true`) are skipped. agy decides real subagents from `conversation_summaries.db` `parent_conversation_id` and falls back to its no-`USER_INPUT` heuristic when the row or database is missing, except that a session whose `context role` is worker is not a subagent; a real subagent skips `context-check`. agy has no compaction hook event, so its warning mark resets when the transcript tokens drop below the threshold after compaction.
The worker-list lookup follows `--cursor <nextCursor>` until the last page, stops on a repeated cursor and caps pages.
The worker handoff message tells the worker to send `worker_done` instead of a handoff when the unit in progress completes the task, and not to write a handoff when `worker_done` was already sent.
Before emitting a worker handoff, `context-check` adds `.bank-handoff.md` to the repository's local exclude file (`git rev-parse --path-format=absolute --git-path info/exclude` for the event `cwd`, or the process `cwd` when `cwd` is absent) without editing tracked files, so `git add -A` cannot commit it; a non-git cwd or write failure leaves the warning unchanged.

### 10. Guards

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
| agy `after-tool` inject | guard fires | signals are still recorded, but the injected text is dropped because agy has no channel to inject `PostToolUse` context | - |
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
| `tool-call-inject` | `subagent-start` inject | tells a subagent its read-call budget from `guards/global/tool-cap-block/caps.ts`; a main-session event does not fire | subagent starts without the message |
| `tool-cap-block` | `before-tool` block | counts read calls (`Read`, `Grep`, Bash `cat`/`grep`/`rg`) per subagent in the state dir; blocks once the count reaches the cap; non-read tools and main sessions do not count | read proceeds |
| `tool-cap-warn` | `after-tool` inject | counts read calls per subagent; injects once at 80 percent (rounded up) of the cap; main sessions do not count | no warning |

**Invariants**:
- A guard reply never grants permission; a block denies or context is injected.
- A guard check runs in a separate killable process.
- Guard matching and checks fail open for the affected guard.
- The engine reads declarations from this repo's `guards/` folder for each dispatch; the bank holds only signals and check state.
### Group learn

**Trigger/Input**: `bank group learn [--group <name>] [--dry] [--since <iso|Nd|Nh>] [--now <iso>]`; owner messages from Claude, opencode and agy transcripts, group `inbox.jsonl`, `guide.md`, `howto/*.md`, `me.md`, `cases.jsonl`, the agent reply just before each owner message, and `SOUL.md` and `MEMORY.md` of each bot folder in the group (read only; an absent folder or file is skipped, an unreadable file is named on stderr); cursor at `<bank>/.cache/group-learn/<name>.json`.
The cursor holds `lastRunAt`, `cost`, optional `tokens` (written only when token usage is present; existing cursors without `tokens` still read), `runs`, `pending` (each with `since`) and bounded `seen` (SHA-256 prefixes of processed messages, no message text).
The reader window starts at the cursor `lastRunAt`, else `now - group_memory.first_run_window_ms`, or at `--since` when given.
When `--since` is later than the cursor `lastRunAt`, `lastRunAt` is not advanced.
Each step selects its CLI and model with `<cli>:<model>` via `group_memory.learn_scan_model` (default `agy:gemini-helium-medium`, env `BANK_GROUP_LEARN_SCAN_MODEL`) and `group_memory.learn_sort_model` (default `agy:gemini-helium-high`, env `BANK_GROUP_LEARN_SORT_MODEL`); a bare model name means `claude`, allowed CLIs are `claude` and `agy`, and there is no fallback between CLIs.
Scan batch size and attempts per batch are configured via `group_memory.learn_scan_batch_size` (default `40`, env `BANK_GROUP_LEARN_SCAN_BATCH_SIZE`) and `group_memory.learn_scan_attempts` (default `3`, env `BANK_GROUP_LEARN_SCAN_ATTEMPTS`).
Sort batch size, full serialized request ceiling, evidence follow-up ceiling, validation retries, and follow-up round limit are configured via `group_memory.learn_sort_max_items` (default `25`, env `BANK_GROUP_LEARN_SORT_MAX_ITEMS`), `group_memory.learn_request_max_bytes` (default `180000`, env `BANK_GROUP_LEARN_REQUEST_MAX_BYTES`), `group_memory.learn_evidence_max_bytes` (default `16000`, env `BANK_GROUP_LEARN_EVIDENCE_MAX_BYTES`), `group_memory.learn_validation_retries` (default `2`, env `BANK_GROUP_LEARN_VALIDATION_RETRIES`), and `group_memory.learn_followup_max_rounds` (default `1`, env `BANK_GROUP_LEARN_FOLLOWUP_MAX_ROUNDS`).
Request bytes are measured on the full serialized payload including system text and adapter JSON framing (`agy` enforces `min(learn_request_max_bytes, 191580)`).
When `agy` is selected, it runs in a fresh temp directory outside every group with `--sandbox --disable-slash-commands --input-format stream-json --output-format stream-json --print-timeout <sec>s`, passing the prompt as NDJSON on stdin and checking the last `result` event has `status === "SUCCESS"`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| group | normal | report on stdout under `# Group <name>`, then `Cost: $<n>` for Claude calls and/or `Tokens: <in> in, <out> out, <thinking> thinking, <cacheRead> cache read, <total> total` for `agy` calls, and a durable receipt line `Receipt: <path>` on non-dry runs; exit 0 | - |
| model config | unknown CLI or empty model in `learn_scan_model` or `learn_sort_model` | error naming the config key before reading inputs, calling any model, or writing any file | exit 1 |
| run | any `group.json` `autoApply` value | every proposed change recorded by `bank group learn` stays `status: "waiting"` for Học; guide, howto, and `me.md` files are never written directly during `learn` | - |
| run | half-processed or oversized singleton | processed message fingerprints, `pending` and `cost` are saved to the cursor; `lastRunAt` and `runs` do not advance; oversized singletons are reported in stderr and `unprocessed` without skipping or blindly retrying unchanged input, and unrelated items/groups proceed | next run skips already-processed messages and retries unprocessed ones |
| inbox line | processed or dropped-line refusal | removed from `inbox.jsonl` after the report is built and files are written; lines added during the run stay | unprocessed lines stay with a warning and hold the cursor; malformed lines stay with a warning and do not hold the cursor |
| broken transcript | retried with `pending[].since` | old messages before `since` are excluded; readable messages are processed once; completed lines are read once; each file is named once | - |
| shared bot | multiple groups share a bot path | sort may emit `other_group` points to hand off a non-inbox event belonging to another listed group | if no group accepts a handed-off event (target did not flag it, handed it on, did not run, or failed), report emits an `unsure` line |
| run | model call, scan/sort parse, reader or concurrent guide, howto or cases change fails | no writes; inbox, guide, howto, cases and cursor stay as they were | error line, exit 1 |
| `--dry` | normal | prints diff and report; writes no file, proposal file, receipt, cursor or cache dir | - |
| `--group` | unknown name, bad flag or value | usage or unknown-group message on stderr | exit 2 |
| groups dir | missing or unreadable | stderr error | exit 1 |
| groups dir entry | directory without `group.json` | ignored | - |
| report entry | quotes owner words (guide or howto change, `me.md` proposal, fact, `unsure` line, shared-bot handoff nobody accepted) | carries the line `agent reply: "<reply>"`, the agent reply just before those words (skipping `NO_REPLY`) collapsed to one line, its last `group_memory.report_reply_max_chars` characters; a change entry puts it between `after:` and `owner words:`, any other entry follows it as `  - agent reply: ...` | an inbox line or an empty reply reads `agent reply: none` |
| run | `--group` omitted | every listed group in turn | one group failing sets exit 1 and the rest still run |

#### Learning prompts and judgment bar

`prompts/learn/lesson.md` is the single owner of the four questions that define a lesson worth recording. Read `prompts/learn/lesson.md` for the questions.

- `prompts/learn/scan.md` embeds `prompts/learn/lesson.md` via `{lesson}` (a missing or empty `lesson.md` fails before model calls), applies questions 1 and 2, and returns strict NDJSON lines `{ id, result: "keep" | "skip", reason }`.
- `prompts/learn/sort.md` embeds `prompts/learn/lesson.md` via `{lesson}` (a missing or empty `lesson.md` fails before model calls), sees `me.md`, `guide.md`, `howto/*.md`, dropped lines, prior decisions, and bot `SOUL.md`/`MEMORY.md` files, and returns a strict single JSON object `{ events, points, requests }`.
- Follow-up evidence retrieval runs at most `learn_followup_max_rounds` per original review batch, reading only allowlisted local repo catalog ids (`cat:me`, `cat:guide`, `cat:howto:<file>.md`, `cat:bot:<index>:<file>`) within `learn_evidence_max_bytes` and the full request ceiling; missing/unfit evidence is recorded in `notChecked` and prevents an `accept` recommendation.
- `prompts/learn/cron.md` runs `bank group learn` once, inspects the durable receipt at `<bank>/.cache/group-learn/receipts/<YYYY-MM-DD>-<runId>.json`, verifies referenced proposals without rejudging or running a second explanation pass, and atomically writes `<YYYY-MM-DD>.verified.json` only after all checks pass.
- On a failed scheduled run (including a missing proposal), it reports the error in chat and creates or updates one Needs you item.
- When the owner asks in chat to accept, reject, or reconsider a line, `prompts/learn/decide.md` directs them to Học without applying decisions in chat.

### Group learn proposals

**Trigger/Input**: `bank group learn` writes explained proposals; `bank group explain`, `bank group decide`, and `bank group proposals` enrich, decide, and list them.
Storage: `groups/learn/<YYYY-MM-DD>.jsonl` (one JSON object per line, no `group.json`; skipped by `bank check`).
Receipts: `<bank>/.cache/group-learn/receipts/<YYYY-MM-DD>-<runId>.json` (`{ version: 1, date, runId, startedAt, finishedAt, ok, groups: [{ group, status, created, updated, previouslyCommitted, errors }] }`).
Index: `<bank>/.cache/learn-index.json` (`{ version: 3, days: { [day]: { count, waiting, accepted, rejected, failed, size, mtimeMs } }, byFile: { [target]: [{ day, number }] } }`); rebuilt in full when missing, corrupt, or wrong version, otherwise `stat`s each day file and rereads only days whose `size` or `mtimeMs` changed or that were added, removing deleted days.

**Fields and writers**:
- `bank group learn`: `day`, `number` (1-based within day), `op` (`add`|`edit`|`delete`), `targets` (array of `{ group, target, before, text, ownerWords, agentReply }`, where `target` is `me.md`, `groups/<group>/guide.md`, or `groups/<group>/howto/<file>.md`; a new `howto:<file>.md` and its `guide.md` pointer share one proposal and decision), initial `decision: { status: "waiting", at }`, explanation fields `title`, `situation`, `rule`, `reason`, `recommendation`, plus `answers` (4-element `yes|no|unknown` array), `evidenceIds`, `sources` (resolved strictly from the verified event/evidence store by id), `notChecked`, `priorDecision`, and `guidePointer`.
  `recommendation` is `accept` only when all four answers are `yes` and `notChecked` is empty; otherwise `reject`.
  `agentReply` is collapsed to one line and clipped to the last `group_memory.report_reply_max_chars` characters, sharing the same helper as the report.
  `ownerWords` and `agentReply` pass through secret redaction before storage; if `text` or `before` matches a secret pattern, that proposal is skipped without modifying it and stderr names the group, target, op, and pattern names (never the secret value).
  When all items are skipped and no day file existed yet, no empty day file is created.
- `bank group explain`: `title`, `situation`, `rule` (Vietnamese), `reason`, `recommendation`.
- `bank group decide`: `decision` (`{ status: 'waiting'|'accepted'|'rejected'|'failed', at, reason? }`).
- Decision history resolution (`resolveDecisionHistory`): resolves `{ ruleRevision, scope, effectiveAt, priorDecision }` strictly from explicit proposal history; returns `'unknown'` for missing history and never infers timing from file mtime, ingestion time, or current rule presence.
- Correction incidents store: `<bank>/.cache/group-learn/incidents.jsonl` (directory mode `0o700`, file mode `0o600`, no raw message text or paths identifying people).
  `bank group learn` no longer writes raw `active` rows to `cases.jsonl` (existing historical rows stay intact, and `cases.jsonl` continues to hold `dropped` rows for rejection/undo and `dropLesson`).
  A structured incident is recorded idempotently by `incidentKey` only for `kind === 'correction'` on an `accepted` lesson whose `effectiveAt` is strictly before the original `eventAt`, distinguishing confirmed violations (`violationConfirmed: true`) from unresolved causes (`violationConfirmed: false`).
- Rejection-time comparison: when an `add` proposal matches a rejected proposal or a `dropped` row in `cases.jsonl`, `bank group learn` compares the original event timestamp (never run ingestion time) against the rejection timestamp.
  Events not strictly after rejection are skipped with an `unsure` note; events strictly after rejection open a `waiting` reconsideration proposal with `reconsideration: true` and `priorDecision` (never automatic restoration).

**Deduplication and ordering**:
- Two incoming proposals with `status: 'waiting'` merge into an existing `waiting` line when they share `op`, normalized rule text (trimmed, leading `- ` stripped, whitespace collapsed, lowercased), and `scope` (`me.md` maps to `global` across groups; otherwise the target path such as `groups/<group>/guide.md` or `groups/<group>/howto/<file>.md`): `add` keys on `text`, `edit` keys on both `before` and `text`, and `delete` keys on `text || before`.
- Merging appends `{ group, target, before, text, ownerWords, agentReply }` to `targets` (keeping exact per-target values and skipping only an exact duplicate `(group, target, before, text)` entry), without overwriting the proposed action, explanation fields, `priorDecision`, or any non-`waiting` decision.
- Lines whose `decision.status` is not `'waiting'` are never merged into.
- At the end of a non-dry `bank group learn` run that recorded proposals, unpinned lines (all explanation fields `null` and `decision.status === 'waiting'`) are sorted stably with group rules first and `me.md`-only proposals last, then by primary group `targets[0].group`, and numbered sequentially starting after the highest number among pinned lines (lines with any non-null explanation field or a non-`waiting` decision keep their numbers).

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `bank group explain --day <YYYY-MM-DD> [--file <path>]` | JSON array or JSONL on `--file` or stdin; every entry names an existing integer `number` and string `title`, `situation`, `rule`, `reason`, `recommendation` | updates only those explanation fields atomically | bad args, missing day, unknown number, invalid entry, or malformed JSON: exit 2; file unchanged |
| `bank group decide --day <YYYY-MM-DD> --status <status> --numbers <n,...> [--reason <text>] [--at <iso>]` | status in `waiting\|accepted\|rejected\|failed`, existing day and numbers | `accepted` writes exact approved target text atomically (multi-target all-or-none), idempotent if already present, refuses secret hits and unsafe paths/symlinks; `rejected` records a dropped case in each target group's `cases.jsonl` (idempotent); `waiting` reverts an `accepted` line (removing only its written text, failing if the file changed there) or removes the dropped case of a `rejected` line from `cases.jsonl`; updates `decision` atomically and updates `.cache/learn-index.json`; in a bank git repo, each decision that writes target files commits only its touched target files in one commit with a `Bank-Learn: <day>#<number>` trailer (pre-existing uncommitted changes to those targets are committed first as a plain commit with no trailer; non-git banks skip commits; other dirty or staged bank files stay out of both commits) | bad args, invalid status, missing day, unknown number, secret hit, unsafe path/symlink, or target changed since run: exit 2; on `accepted` write or commit failure, target files are restored and the line returns to `waiting` with `reason` |
| `bank group proposals --days [--json]` | normal | lists days newest-first with counts and waiting counts, reading only `.cache/learn-index.json` | bad args: exit 2 |
| `bank group proposals --day <YYYY-MM-DD> [--json]` | normal | lists proposals for that day, reading only that day file | missing day or bad args: exit 2 |
| `bank group proposals --file <target> [--json]` | normal | lists proposals targeting that file newest-day-first then `number`, reading only day files referenced in `.cache/learn-index.json` (including merged `targets`) | bad args: exit 2 |
| `bank group report [--group <name>] [--since <iso|Nd|Nh>] [--now <iso>] [--json]` | normal | prints local summary of proposal counts and oldest pending age, incident counts, `errorStatus` (`no_opportunities`\|`no_observed_errors`\|`errors_observed`), `improvement` (`insufficient_denominator` without positive baseline and current opportunities), and source coverage without printing raw owner messages, replies, or paths identifying people | bad args: exit 2 |
