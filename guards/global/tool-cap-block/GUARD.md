---
id: tool-cap-block
behaviour: stop a subagent that spent its read-call budget so it reports instead of looping
fact: read-call count of the calling subagent
source: user order: 2026-11-06 cap logic lives in the guard's own check.mjs (backlog feat-tool-call-cap-guard, level-1 plan slice 6)
created: 2026-11-07
event: before-tool
effect: block
---
read budget spent: report now, what is done and what remains
