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
| `prompts/protocol/*.md` | file not named in `prompts/group-protocol.md` | error | - |
| note `summary:` | over 80 chars | warn: `<path>: summary <n> chars`, shorten to one line | - |
| non-overview live note | over `knowledge.note_warn_chars` | warn: split into sub-subject notes | - |
| knowledge refs | line ref `file:123`, missing source path, or unknown commit | warn: reference the file only / missing path / unknown commit; invalidated notes and invalidated fact lines skipped | - |
| group session load | the resolved `prompts/group-protocol.md`, bank `me.md`, and the group notebook (`guide.md` plus inbox entries, as `bank context` shows) over `context.total_warn_chars` | warn only | - |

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
| `Stop` / `PostToolUse` | over the session's threshold | warns (or `Stop` blocks for a lead) once per session; non-lead `Stop` requires `stop_hook_active`; lead `PostToolUse` skips `agent_id` subagent calls | repeats are silent until `PreCompact` |
| `PreCompact` | normal | prints the plain-text summary instruction on stdout and resets the session's Stop/PostToolUse markers and transcript cutoff | - |
| transcript | Claude assistant `message.usage` or `compact_boundary` `postTokens`; agy `PLANNER_RESPONSE` `input_tokens` + `cache_read_tokens`; records older than the last `PreCompact` (`timestamp`/`created_at`) ignored | warning size read from the record | - |
| stdin / transcript | invalid JSON or non-object input, missing or unreadable transcript | prints nothing, exit 0 | - |
