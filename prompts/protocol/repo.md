# Repo records

Two files per repo in `knowledge/<repo>/`: `overview.md` says what the repo is and where to look; `decisions.md` holds what the owner decided about it.

## Overview note

Path `knowledge/<project>/overview.md`, one per project; the entity's own remote goes in Repo path, another project's remote in one `## Related` line; no local checkout -> folder = repo name, stated in Aliases. Creating a missing overview: README and repo structure are enough.

Template (headings verbatim; drop any heading with no content, never write `none`):

```
---
summary: <what the project does; one line, at most 80 characters>
source: <files actually read: README, docs/map.md, layout, a Confluence URL>
created: YYYY-MM-DD
---
## Purpose
## Aliases
Key prefix: <PREFIX>               # optional; 2-6 uppercase letters, overrides folder-derived initials
## Repo path
## Docs
## Entry points
## Related
```

- **Purpose**: <=~10 sentences, in order, absent point omitted: what it does and for whom; place in the system (inputs from, outputs to, exact entity names); boundaries (what it owns vs does not though often confused, pointing to Related); 3-6 key terms; status (live, legacy, replaced by). No internals, numbers, history, task state.
- **Aliases**: every name the entity is known by (bank project name, local checkout name, workspace name, dataset prefix), plus optional `Key prefix: <PREFIX>` (2-6 uppercase letters; overrides the folder-derived initials for backlog item keys).
- **Repo path**: remote (host + `org/repo`, host stated for GHE) and local checkout path(s).
- **Docs**: where its docs live: repo `docs/` and external URL (Confluence/Jira).
- **Entry points**: one line per "problem or task -> file to open"; repo with `docs/map.md`: one line `-> docs/map.md`; an object family is one pattern line (`table <dataset>.<t> -> models/<dataset>/<t>.sql`), not one line per object.
- **Related**: cross-project pointers (bank project name + repo/path + relation), written in both projects' overviews.

Rules:
- Legacy `Label:` line (`Aliases:`, `Repo:`, `Entry points:`) counts as that section: add under it, never add a duplicate heading beside it.
- `source` lists the files read when the overview is created or after an `Overview rewrite`; a pointer edit leaves `source` unchanged.
- Never index the project's other notes in the overview (`bank search` finds them).
- Session pointer edit (add or replace a verified-wrong pointer):
  Put the line under its section (create the heading if absent, leave the rest of a legacy overview as is); on replace, also fix every line in that overview naming the old value.
  When the other project has no overview and its checkout exists, create it from README (folder = its bank project name).

## Decision log

`knowledge/<repo>/decisions.md` holds the owner's decisions in force that the code alone would mislead on.

- When the owner settles something, read the file first. If their words go against a line, edit that line and tell the owner what it said before; when their words may be older than the line, ask first and change nothing. Otherwise add a line only for a lasting decision that the code alone would mislead on.
- When the owner talks to you directly, or a report you receive quotes the owner's decision: write it, then tell the owner in one line. If a bot or coordinator started you, write nothing and quote the owner's words in your report; it records them.
- A decision about a repo goes here, not to `bank group inbox`.
- One line per decision: `- <what, why> (source: <ticket, or the owner's words>, YYYY-MM-DD)`; add when to revisit only if the owner said so.
- When the file does not exist: create it with frontmatter `created: YYYY-MM-DD` and `summary: <one line, at most 80 characters>`.
- Leave out one-job instructions, ideas still under discussion and agents' own choices.
- Ask the owner about a line that looks stale; remove a line only when they confirm it no longer applies.
- Design rationale stays in repo docs, task plans in tickets, work preferences in the guide or `me.md`.
