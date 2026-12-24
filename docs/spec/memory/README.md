# Memory: bank search, sync and check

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
| `prompts/protocol/*.md` | file not named in `prompts/group-protocol.md`, except `backlog.md` | error | - |
| `prompts/pstack/version` | missing, empty, or not a bare semver | error | - |
| `prompts/protocol/dispatch.md` | missing or empty; Presets table missing or empty; a Roles row names an unknown role or a missing role file; a Roles row pstack need has no Models row; a Presets cell names an unknown role or CLI | error | - |
| `prompts/agents/*.md` | file not listed in `prompts/protocol/dispatch.md` Roles | error | - |
| `prompts/pstack/models.md` | missing or empty; Models or Effort levels table missing or empty; a row has an empty pstack role, an empty or malformed cell, or an effort suffix in a cell; an Effort levels row names an unknown CLI; a preset role's `pstack need` (or the role name when it has none, and always for `lead`) has no Models row, or that row has no model for the preset's CLI | error | - |
| `prompts/agents/*.md`, `prompts/pstack/*.md`, `prompts/protocol/dispatch.md` | a model name from the Models table appears outside the `Models` table of `prompts/pstack/models.md` | error | - |
| note `summary:` | over 80 chars | warn: `<path>: summary <n> chars`, shorten to one line | - |
| non-overview live note | over `knowledge.note_warn_chars` | warn: split into sub-subject notes | - |
| knowledge refs | line ref `file:123`, missing source path, or unknown commit | warn: reference the file only / missing path / unknown commit; invalidated notes and invalidated fact lines skipped | - |
| group session load | the resolved `prompts/group-protocol.md`, bank `me.md`, and the group notebook (`guide.md` plus inbox entries, as `bank context` shows) over `context.total_warn_chars` | warn only | - |

A `guide.md` names a howto page when it contains `howto/<name>.md`, or a backticked `<name>.md` on a `read ... first` pointer line, or a backticked filename that matches an existing page under `howto/`.
Every Markdown page under `groups/<group>/howto/` must be named, and every named page must exist.

### 3. Backlog verbs

**Trigger/Input**: `bank backlog <verb> [args] [--project p]`; the agent and dispatcher.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `add` | normal | item written by exclusive create under the project key lock with `key: <PREFIX>-<n>` (initials or overview `## Aliases` `Key prefix:`, 1 + max across open and `done/`), `created:`, `kind:`, derived `status:`; prints the id | - |
| `add` | parent lacks color | assigns an unused palette color under the project lock, including groups with open children of done parents | palette exhausted: exit 2, no child |
| `add` | no `--kind`, empty or over-5-word title, bad id or over 60 chars, `--parent` not an item, `--waits-on` invalid or without `--intent` | stderr, exit 2 | no file |
| `add` | id exists, also by a race | `<id> exists; pick another --id`, exit 2 | no file |
| `add` | derived or overview `Key prefix:` outside 2–6 uppercase letters | stderr naming `Key prefix:` in overview, exit 2 | no file |
| `tag add\|rm` | valid lowercase slug | adds or removes one tag; duplicate add and absent removal leave the item unchanged | invalid input: exit 2 |
| `tag add\|rm` | key or id shared by open and done items | a key changes only its own item file; an id names the open item, else the latest done file | unknown ref: exit 2 |
| `list` | normal | one line per open item (`- <key> <title>` when keyed, `- <id>` when unkeyed) with kind, status, waits-on, drift, flags (`gh as of <age>`, plus Orca worker flags `[lead stopped]`, `[N worker dead]`, `[no live worker]` on `running` items), assignee, owner, PR; `[idle <n>d]` suffix when the idle age reaches `idle.amber_days` (7); `parent:` and `blocked:` sub-lines; uncapped `Cleanup` block (idle links, parents whose children are all done, open Todo lines of items done in the configured recent-done window) | - |
| `list` | done dir unreadable | cleanup block dropped | items still listed |
| `show` | normal | bounded view: frontmatter, `# <key> <title>` (or `# <title>` without key), Intent, Parent, Plan, numbered open Todo, Notes, latest comments with an older-count line | - |
| any id verb (`show`, `status`, `assign`, `comment`, `todo`, `claim`, `release`, `drop`, `done`) | item key given (case-insensitive) | resolves key to slug before running; unknown key fails `unknown item <key>; run backlog list`, exit 2; `--parent` and `--waits-on` stay slug-only | - |
| `status` | normal | lane set per item fields; optional comment appended | - |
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
| `done` | normal | `status: done`, `waits-on:` cleared, Notes and Comments kept, `Done:` line, moved to `done/`, link removed, log reminder printed | - |
| `done` | `kind: fix` without `Cause:` or `catchable:` | stderr warning; still closes | - |
| `done` | `--evidence` without a path | stderr, exit 2 | not done |
| `done` | today's done file exists | `<id> already marked done`, exit 2 | item stays open |
| verb | missing, unknown or removed (`migrate-colors`, `backfill-keys`) | usage, exit 2 | files untouched |
| any verb | `--measure` | stderr, exit 2 | unchanged |
| any write | concurrent writers | every update kept, no torn file | - |
| `status`, `assign`, `comment`, `todo` | normal | every item change writes a `touched:` ISO frontmatter stamp; unknown frontmatter keys and body lines of an existing ticket are kept | - |
| bank | missing | missing-bank message, exit 2 (`sync --bg`: silent exit 0) | none |

### 4. Backlog sync

**Trigger/Input**: `bank backlog sync [--bg]`; open items with a link; `gh` in each link's checkout; the sync cache.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| linked item | landing PR merged after link time | item closed as in step 3 `done` with `Done: PR <n> merged <date>, branch <b>`; cache entry dropped; prints `moved <id>: ...`; writes one `merge` ledger row | - |
| linked item | landing PR merged and the body has open `- [ ]` Todo lines | item stays in the backlog with its link; cache entry dropped; prints `not moved <id>: PR <n> merged <date>; <count> open Todo lines left` (`backlog done` by hand still closes) | - |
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

### 5. Ledger, roles and hooks

**Trigger/Input**: `bank ledger [filters] | ledger add`, hook JSON on stdin; per-project `work/<p>/ledger/<YYYY-MM>.jsonl`; role map and session caches under `<bank>/.cache`.

| Input | Condition | Observable result | On failure |
|---|---|---|---|
| `bank ledger` | normal | prints matching rows in time order (`t`, cli, session prefix, actor, role, item, action, detail), joining a `commit` row's PR from `gh` | `gh` fails: rows print without the PR |
| `bank ledger` | filters | `--item`, `--since <YYYY-MM-DD\|Nd\|ISO>`, `--actor`, `--session <prefix>`, `--project`; default project from cwd repo else session project list; empty prints `no ledger events` | invalid flag or `--since`: stderr, exit 2; missing bank or no project: exit 2 |
| `bank ledger add` | normal | appends one row with action, item, detail, branch, cli, session, actor, role from flags or env and role map | invalid flags or missing action: silent exit 0; missing bank: exit 0, nothing written |
| `bank ledger-hook` | hook JSON | records kept rows: `dispatch` (subagent Agent/SubagentStart, orca worker-start, failed worker-start), `unit:done`, `review`, `pr:open`; writes the role-map spawning marker on PreToolUse worker-start; a failing dispatch stage is recorded from PostToolUseFailure | empty or invalid stdin: silent exit 0 |
| `unit:done` | subagent path | written once per finished unit only when it matches a `dispatch` row (child session match, or legacy null-child_session match by parent session/actor); a repeated Stop of the same child keeps first role and item and writes no second `unit:done`; a Stop with no matching dispatch row (e.g. a Claude internal fork) writes no `unit:done` | - |
| `unit:done` | orca `worker_done` path | `--dispatch-id` must match a `dispatch` row's `meta.dispatch_id` and no earlier `unit:done` for that dispatch may exist; otherwise no `unit:done` is written, also when the dispatch row arrives later; repeated `worker_done` events add no second `unit:done` | - |
| `review` | subagent reviewer | on SubagentStop, with or without a matching dispatch row or an earlier `unit:done`, writes a `review` row with `meta.via: subagent`, child session, verdict/verdict_raw, range, findings and findings_by_kind; no VERDICT line writes no row; repeat of the child's latest verdict, verdict_raw and range writes no row; a new verdict or range is a new review round | - |
| `review` | reviewer orca `worker_done` | with a `--dispatch-id`, with or without a matching dispatch row or an earlier `unit:done`, writes a `review` row with `meta.via: orca` and `dispatch_id`; role from the role map, else the dispatch row, else the orca task spec; no VERDICT line writes no row; repeat of the dispatch's latest verdict, verdict_raw and range, or of any Stop review of the same cli+session, writes no row | - |
| `review` | reviewer as separate top-level session | on Stop for Claude, opencode and agy (no `agent_id`), role resolved from `agent_type`/`agent`/`role`, else role-map handle (`actor` or `ORCA_TERMINAL_HANDLE`), else worker-session roles, else bot cwd; a reviewer verdict writes one `review` row with `meta.via: session`, `child_session: null`, `dispatch_id: null`, session id from `session_id` or `conversationId`, message from `last_assistant_message`, item/actor from branch claim, role map and cwd; never writes `unit:done`; repeat of same verdict/verdict_raw/range on same cli+session is skipped | no VERDICT: no row |
| dropped kinds | any input | `commit` and a merge from a git hook, `log:close`, `clean:*`, `handoff:*` are never written by code in this repo; `backlog:add\|claim\|assign\|status\|done\|drop` come from the backlog verbs and `merge` only from backlog sync; `backlog comment`, `backlog todo` and `role-register` write no row | - |
| `bank role-register` | normal | registers a terminal handle's role (`lead\|bot\|dispatcher\|brainstormer\|reviewer\|implementer\|researcher\|thinker\|comment-sicko\|poteto-agent`) and optional `--item`, printing `registered <handle> as <role> (<mode>)` | bad or missing args: usage, exit 2; missing bank: exit 2 |
| `bank git-guard` | PreToolUse Bash JSON | denies `git checkout\|switch` away from main in the main checkout, denies `git push` when the branch's PR is merged and none is open, reminds on `git worktree add -b <b>` when `<b>` has no claim; prints a PreToolUse JSON envelope | invalid JSON or other tools: silent exit 0; `gh` failure allows the push |
| `bank agent-isolation` | PreToolUse Agent JSON | strips the `isolation` input for `explore` or worker roles, or when the prompt names `.worktrees/`, carrying every other input field | otherwise silent exit 0 |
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
