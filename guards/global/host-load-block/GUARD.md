---
id: host-load-block
behaviour: never start synthetic CPU load (busy loops, stress) on this shared host
fact: busy-loop code in the shell command or in a script file it runs
source: user order: 2026-12-12 "1 đồng ý" (keep the ban on synthetic CPU load; stress with parallel copies of the real tests)
created: 2026-12-12
event: before-tool
effect: block
match-tool: Bash
---
Synthetic CPU load is banned on this host: busy loops time out every session's hooks.
To test behaviour under load, run N parallel copies of the real test files instead.
