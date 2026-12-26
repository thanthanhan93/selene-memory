# Repo records

Two files per repo in `knowledge/<repo>/`: `overview.md` says what the repo is and where to look; `decisions.md` holds what the owner decided about it.

## Overview note

`knowledge/<project>/overview.md`, one per project; README and repo structure are enough to create it.
Keep the headings verbatim; drop a heading with no content, never write `none`.

```
---
summary: <what the project does; one line, at most 80 characters>
source: <files actually read: README, docs/map.md, layout, a Confluence URL>
created: YYYY-MM-DD
---
## Purpose
<at most ~10 sentences, in this order; skip a point that does not apply:
what it does and for whom;
where its inputs come from and its outputs go, by exact entity name;
what it owns, and what it is often wrongly thought to own (point to Related);
3-6 key terms;
status: live, legacy, replaced by.
No internals, numbers, history or task state.>
## Aliases
<every name: project name in the bank, checkout, workspace, dataset prefix>
Key prefix: <PREFIX>   # optional; 2-6 uppercase letters for backlog keys, overrides the folder initials
## Repo path
<remote as host + org/repo; local checkout paths>
## Docs
<repo docs/; external URLs>
## Entry points
<one line per problem or task -> file to open>
## Related
<project name in the bank + repo/path + relation; written in both projects' overviews>
```

- Repo with `docs/map.md`: Entry points holds one line, `-> docs/map.md`.
- Object family: one pattern line in Entry points (`table <dataset>.<t> -> models/<dataset>/<t>.sql`), not one line per object.
- No local checkout: name the folder after the repo and say so in Aliases.
- Another project's remote goes in one Related line, not in Repo path.
- Do not list the project's other notes; `bank search` finds them.
- `source` changes only when the overview is created or rewritten.

To add a pointer, or replace one you verified is wrong, in a session:
- Put it under its section and leave the rest as is.
- A legacy label line (`Aliases:`, `Repo:`, `Entry points:`) counts as that section; create a heading only when the page has neither that heading nor that label.
- On a replacement, fix every line that names the old value, in this overview and in the related project's overview.
- When the related project has no overview but its checkout exists, create one from its README, in the folder of its bank project name.

## Decision log

`knowledge/<repo>/decisions.md` holds the owner's decisions in force that the code alone would mislead on.

If a bot or coordinator started you: write nothing, even when the owner talks to you; quote the owner's words in your report, and whoever started you records them.
Otherwise, when the owner settles something about a repo, directly or quoted in a report you receive, read the file, then:
- Their words go against a line and may be older than it: ask, change nothing.
- Their words go against a line otherwise: edit that line and tell the owner what it said before.
- New, lasting, and the code alone would mislead on it: add `- <what, why> (source: <ticket, or the owner's words>, YYYY-MM-DD)`, plus when to revisit if the owner said so. Create a missing file with frontmatter `created: YYYY-MM-DD` and `summary: <one line, at most 80 characters>`.

After you write, tell the owner in one line.
Remove a line only when the owner confirms it no longer applies; ask when one looks stale.
Leave out one-job instructions, open ideas, agents' own choices, long design rationale (repo docs) and task plans (tickets).
A repo decision goes here, not to `bank group inbox`.
