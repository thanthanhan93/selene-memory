---
name: log
description: Write or update the session log in the memory bank now.
argument-hint: "[final] What to stress in the log"
---

Write the session log now. Format: the log reference named in the Memory bank protocol (session-start context).
Arguments, when given, name what to stress; a first argument `final` means the session is done (step 3).

1. **Write.** Read the `log.md` path the Memory bank protocol names, then write or update the log per it. Stress any arguments passed to this skill.
   Done when the log has the headings `log.md` names, in its order.
2. **Todo** (skip when called by `/handoff`): if a backlog item is claimed, Read `prompts/protocol/backlog.md` and update the item's Todo through `backlog todo` per it.
   Never create, claim, or edit backlog items when called by `/handoff`.
   Done when the Todo matches the remaining work, no item is claimed, or `/log` was called by `/handoff`.
3. **Reply.** When invoked directly by the user, reply with the log path only, one line.
   Done when the single-line reply is sent, or the skill was called by another skill.
