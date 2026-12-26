# Knowledge note format

## Before writing

- Search the subject with `bank search <terms>`, then re-read the note right before editing it. Create a note only when none covers the subject.
- When the owner states a fact, check it if this session can. When it cannot, write it with the owner's quote as `source`; when it also contradicts a note, leave the note and ask the owner.
- When a note is wrong or outdated, re-check the source, invalidate the wrong line and add the correct one.
- When a repo's purpose, docs place, entry point or link to another repo changes, update its `overview.md` in the same task.
- Name every note you changed in the reply.

## Note format

File `knowledge/<scope>/<slug>.md`, `<scope>` = the project folder name, or `global` for a fact that needs no specific repo; one subject (flow, entity or system) per note; each fact passes the knowledge test.

```
---
created: YYYY-MM-DD
summary: <one line, at most 80 characters>
invalid_at: YYYY-MM-DD          # only once the whole note is no longer true
---
- <fact, short> (source: <file path, no line | url | commit | cmd <command>, <YYYY-MM-DD> | user <YYYY-MM-DD> "<quote>">)
- <fact, short> (source: <...>; invalid_at: YYYY-MM-DD, <short reason>)   # once this fact is no longer true
```

- `source` per fact line = where that fact was verified: prefer file path or commit (anyone can re-check them) over url; `user <date> "<quote>"` is the weakest (cannot be re-checked). Legacy notes and `overview.md` carry `source:` in frontmatter.
- Invalidate: add `invalid_at:` as the template shows, on the fact line (in its own parens when the line has no source) or in frontmatter for the whole note; keep the file and its text; an invalidated fact or note counts as gone.
- Size & split: keep one coherent subject per note; when `bank check` warns that a note is too long or it spans distinct sub-subjects, split into sub-subject notes, never into loose single-fact notes.
- Cross-project subjects: place a cross-project flow in its primary caller/owner project and link from other projects' `overview.md` `## Related`; place a platform-wide subject with no single caller in `global` (or its infra project).
- Refs in a note body name the file and a heading or term, never a line number (`bank check` warns).
- Tool-neutral framing: write subject and reference notes for any agent as an unbiased reference, with no comparison-against-luna-bank sections or framing.

## The knowledge test

This test covers subject notes. For a repo's overview and the owner's decision log, read `repo.md` in this folder.

A fact joins a subject note iff all five hold:

1. **Subject we do not build.** Another team's system or table, a tool, or a data source.
2. **Learned, not read.** It came from a probe, a measurement, an incident or the user, and no cheap source holds it: the tool's docs or `--help`, repo docs, an ADR, a wiki, a skill or the group guide (cheap = one search or one help command). A cheap source exists: add a pointer to it in the owner project's overview instead (`global` has no overview: add nothing).
3. **Stable.** Still true next month; truth changes only by events outside our own activity. Version pinning declares the boundary. Dated past events ("on D, X scored Y") of external systems are fixed facts and pass; snapshots (row counts, run results, present-tense "X passing") are log material.
4. **Re-checkable.** Each fact carries a `source:` any session can re-check, against the world or with the user.
5. **One subject per note; declarative facts.** An agent reading only the note can describe the subject end to end; each fact states what is true.

Rejected, with their home: our own code, design or decisions → docs (Where behaviour facts live); how the owner wants work done, procedures included → the group inbox (`bank group inbox "<line>"`).

## Where behaviour facts live

Home = colocated with the actor that can make the fact false: repo docs for repos we build, code comments for line-level quirks, `knowledge/<B>/` or global for other people's systems. The bank keeps three parts only: group, knowledge and kanban. Long documents live in the repo; a repo that takes no docs PRs keeps them on Confluence. For such a repo, agents remember a settled decision as a short note in `knowledge/<repo>/`: what was settled, why, the link, the date; `overview.md` points to it. Drafts are temporary files outside the bank. Two-actor facts: prefer the home this session can write to now. A user preference is never a knowledge note (knowledge test, Rejected).
