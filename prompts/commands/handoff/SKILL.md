---
name: handoff
description: Write settled, pending, and next points to a handoff file and print a ready /compact line pointing to it.
argument-hint: "What will the next turn focus on?"
disable-model-invocation: true
---

Arguments, when given, name what the next turn will focus on; tailor the handoff to that.
Never create, claim, or edit backlog items (skip `/log`'s Todo step and never edit `## Notes`).

1. **Write handoff file.**
   - In a project repo: call `/log` with the Skill tool (without editing any backlog item), Read the `log.md` path the Memory bank protocol names, and write or replace the `Handoff:` section at the end of `work/<project>/log/<YYYY-MM-DD>-<HHMM>-<slug>.md` per `log.md` `## Handoff`.
   - In a bot session with no single repo: write `memory/<YYYY-MM-DD>-<HHMM>-handoff.md` in the bot's memory folder.
   - Read the `log.md` path the Memory bank protocol names (`## Handoff`) and include its three groups (for the bot `memory/` file as well).
   - Done when the handoff file exists on disk with those three groups filled in and no backlog item edited.
2. **Reply with path and `/compact`.**
   - Tell the owner the exact file path written.
   - End with one code block containing a paste-ready `/compact` line pointing to that path, without restating the handoff body:
     ```
     /compact Preserve the handoff path <path> and read it first after compacting to restore settled, pending, and next points.
     ```
   - Done when the owner has the path and can paste the `/compact` line unchanged.
