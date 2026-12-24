# Backlog item format

File `work/<project>/backlog/<id>.md`; a plan with design detail beyond `Todo:` lines (or too long for `backlog show` to print whole) goes to a work doc named by `Plan:`.

```
---
created: YYYY-MM-DD
key: <PREFIX>-<n>               # assigned on add; unique per project
kind: fix|feat|chore|decision
status: triage|todo|ready|running|review|blocked|done
assignee: <agent>               # optional; Orca agent id holding the item
waits-on: <item id|condition>   # todo only
dispatch: <ctx_id>              # optional; Orca dispatch id when running
color: <palette name>           # assigned to a parent when its first child gets one (add or status --parent)
tags: <slug>, <slug>            # optional; lowercase topic tags
---
# <title>
Intent: <why + finish line, one line>
Parent: <item id>               # optional; full resolved item id
Cause: <path:line or PR n>      # kind fix: the first place the system went wrong
catchable: yes|no               # kind fix: whether the process should have caught it
Todo:
- [ ] next action               # open lines first; numbered 1..N in show
- [x] finished line             # kept
Plan: <path>                    # optional
## Notes                        # optional; item context (see Notes and Comments)
## Comments                     # append-only; written by backlog comment/assign/status
- YYYY-MM-DD HH:MM <author>: <text>
```

- Kind: `fix` restores intended behaviour; `feat` adds behaviour; `chore` changes no behaviour (docs, refactor, data); `decision` the finish line is a recorded decision. Every kind ends as in Done.
- Id: `<key>-<title slug>` (lowercase, e.g. `lbf-62-model-effort-eval-sweep`), assigned on add from the item's `key:`; length within `ID_MAX` 60, title <= 5 words (the sentence goes to Intent); pre-key ids are migrated by rename; `--id` remains the escape hatch. Kind is read from frontmatter only.
- Add: `bank backlog add "<title>" --kind <kind> [--parent <key|id>] [--intent "<finish line>"] [--assignee <agent>] [--waits-on <item|condition>] [--cause <path:line|PR n>] [--catchable yes|no]`; `--kind` is required, `--waits-on` requires `--intent` (and not self or a done item id); lane is derived automatically (no `Intent:` → `triage`; `waits-on:` open item or condition → `todo`; else `ready`, no `--assignee` required); `--parent` names an open or done item by key or id and stores its full id.
- Link: `<id>.claim`; line 1 the branch, line 2 `checkout: <absolute git common dir>`, line 3 `linked: <ISO time>`. Meaning: glossary `Item link`. `claim` accepts `--branch <b> --checkout <dir>` for coordinator claims; without flags it refuses the main checkout, a detached HEAD and `done/` items; it prints a warning on stderr (does not fail) when the branch is not `<id>`.
- Cause: a `kind: fix` item carries `Cause:` and `catchable:` before it closes (written by `backlog add` / `status` with `--cause` and `--catchable`); `backlog done` and `backlog sync` warn when either is missing.
- Done: `backlog sync` moves an item whose link has landed to `done/` (refusing while it has open `- [ ]` Todo lines or open children) and promotes `todo` items to `ready` once their `waits-on:` item is done; `backlog done <id> --evidence <path>` closes any kind by hand (decision without PR, merge outside GitHub, parent after its last child, stacked PR), sets `status: done` and writes `Done:`; a close of an item that open items name in `Parent:` refuses and lists them, and only `--force` overrides. Statuses: glossary `Item status`.
- Todo: lines are steps done on the branch before merge, each naming its checkable result (`Tests: allowlist forms pass, narration fails`); never write merge or `backlog done` steps (if an open line carries one after its branch step finishes, drop that tail with `--replace` before ticking); a step that must run after merge becomes its own item before the PR opens.
- Parent: when one goal splits into several items, each landing its own PR, each child carries `Parent: <full item id>` and its own `Plan:`; the parent's Intent is that goal, true only once every child is done, and the parent closes as in Done after its last child. Set, replace or remove it later with `backlog status <id> --parent <key|id|none>` without changing the lane (triage included); `none` removes `Parent:`; a parent that is the item itself, one of its descendants (open or done), or unknown is refused.
  - When B only runs after A and each has its own finish line: `--waits-on`, no parent.
  - When items only share a topic: Todo lines in one item, or separate items with no parent.
- Plan: names the plan's bank path, relative to `$MEMORY_BANK`; written after saving a plan and read when running the item.
- Notes and Comments: `## Notes` holds item context updated during work, so a lead who never saw the defining session can act on it; `## Comments` is append-only results and phase history.
  - Notes carry, when the defining session produced them:
    - Evidence: what was checked, with source (`path:line`, command run).
    - Settled: what the owner chose, and why.
    - Rejected: each dropped option, with its reason.
    - Scope: what the item covers and what it leaves out.
    - Unconfirmed: each `inferred` claim the lead verifies before acting on it.
    - Pointers: work doc, gotchas.
- Commands (which edits go through them: protocol `Backlog item` Change):
  - `show <id>`: bounded read view; displays `<key> <title>` (title alone when unkeyed).
  - `tag add|rm <id|key> <tag>`: add or remove a lowercase slug on request; a key names its exact open or done item, a done id its latest file; repeated add and absent removal leave the item unchanged.
  - `status <id> [<status>] [--intent <s>] [--parent <key|id|none>] [--waits-on <item|condition>] [--cause <path:line|PR n>] [--catchable yes|no] [--dispatch <id>] [--comment "<text>"] [--by <author>]`: run by the status mover (`kanban.md` Mover).
    - `--by` defaults to the session role from the role-map, else `user`; any mover without a role-map entry (including a bot) passes `--by <agent>`.
    - `<status>` is optional when editing `--intent`, `--parent`, `--waits-on`, `--cause`, or `--catchable`; editing `--parent` leaves the lane as is (triage included) and `none` removes `Parent:`; pre-dispatch lane derives as in Add, while `running`/`review`/`blocked` are mover-set and `done` comes from Done.
    - `blocked` requires `--comment` naming the obstacle; `running` requires `assignee:`.
    - `--waits-on` is valid only for `todo` or pre-dispatch edit; `--dispatch` only for `running`.
    - Refuses `done`, non-`triage` without `Intent:`, `todo` without `waits-on:` or naming self/done item, `ready`/`running` while `waits-on:` names an open item, and `--parent` naming the item itself, one of its descendants, or an unknown item.
  - `assign <id> <agent> [--reason "<text>" | --comment "<text>"] [--by <author>]`
    - `--by` defaults to the session role from the role-map, else `user`.
  - `comment <id> "<text>" [--by <author>]`
    - `--by` defaults to the session role from the role-map, else `user`; existing comments stay unchanged (no migration).
  - `todo <id> (--add "<text>" | --done <n,...> | --replace <n> "<text>")`
    - Run `show <id>` first for current 1-based open-line numbers; they renumber after each call, so pass all finished indices in one `--done <n,...>` call.
    - `--replace` updates open line `<n>` in place without changing checkbox state.
  - `claim <id> [--branch <b> --checkout <dir>]`: links the item (see Link).
  - `start <id> --assignee <agent> [--by <author>]`: one command: `git fetch origin`, creates `.worktrees/<id>` on branch `<id>` off `origin/<default-branch>`, claims, assigns and sets `running` through the `claim`/`assign`/`status` paths, then prints the absolute worktree path; checks first and changes nothing when the item is unknown, lacks `Intent:`, waits on an open item or is linked to another branch; a step failure exits non-zero naming the step and what is already done; a rerun keeps finished steps and prints the same path.
  - `release <id> [--force]`: frees the link; used for idle links (`--force` only if the owning branch is gone).
  - `done <id> [--evidence <path>] [--force]`: closes the item (see Done).
  - `drop <id> [--force]`: deletes the item.
  - `list`: open items by status lane, displaying `<key> <title>` (title alone when unkeyed), with `parent:` and `blocked:` sub-lines, a `[idle <n>d]` suffix on rows idle `idle.amber_days` or more, and a `[drift: ...]` flag where `status:` disagrees with the link, the landing PR (head = linked branch, base = repo default branch; landed = merged after link time with no open landing PR) or the worktree (`no worktree`, `worktree missing`, `checkout missing`, `closed PR`, `in worktree`, `open PR`, `not in done/`, `done`), plus `gh as of <age>` when the last `gh` read failed, plus Orca worker flags (`[lead stopped]`, `[N worker dead]`, `[no live worker]`) on `running` items when Orca worker state is available; plus `Cleanup`: idle links, parents with all children done, and open Todo lines of items done within `windows.backlog_done_days`.
  - `sync`: closes items with merged landing PRs and promotes unblocked `todo` items (see Done).
