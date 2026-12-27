# pstack model table

## Models

Reference, not a limit: start from these cells; with strong evidence from the task, the lead may use another model on the same CLI, or another effort on claude and agy, and records why.
On opencode, pass the model with the level written in its cell; a value without a level runs at the default effort; raise the level only after a run failed its check, and record why on the ticket.
When that run also fails its check, hire the `escalation` model and record why on the ticket; when it is refused for budget, use `jet-general/claude-sonnet-5-6#high`.

| pstack role | claude | opencode | agy |
| --- | --- | --- | --- |
| feature, refactoring | sonnet | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| bug-fix | sonnet | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| perf-issue | opus | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| hillclimb | opus | jet-general/gpt-6.1-terra#medium | gemini-4-neon |
| judgment and prose | opus | jet-general/gpt-6.1-terra#medium | gemini-4-neon |
| strongest judgment | opus | jet-general/gpt-6.1-terra#medium | gemini-4-neon |
| arena runners | opus, sonnet | jet-general/gpt-6.1-terra#medium, jet-general/deepseek-v4p1-flash-1214#high | gemini-4-neon, gemini-helium |
| arena cross-judge pool | opus, sonnet | jet-general/gpt-6.1-terra#medium, jet-general/deepseek-v4p1-flash-1214#high | gemini-4-neon, gemini-helium |
| swarm workers | sonnet | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| interrogate reviewers | opus, sonnet | jet-general/gpt-6.1-terra#medium, jet-general/deepseek-v4p1-flash-1214#high | gemini-4-neon, gemini-helium |
| thermos reviewers | opus | jet-general/gpt-6.1-terra#medium | gemini-4-neon |
| no-comments reviewer | sonnet | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| reviewer | opus | jet-general/gpt-6.1-terra#medium | gemini-4-neon |
| explore | sonnet | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| lead | role-lead-gpt | jet-general/deepseek-v4p1-flash-1214#high | gemini-helium |
| escalation | opus | jet-general/claude-opus-5-6#low | gemini-4-neon |
| default effort | medium | high | medium |
| session hook | on | on | on |
| orca seats | antigravity | - | - |

## Effort levels

Per-CLI effort ladder; `bank setup` renders the sheet headers from this table.
The default level for a dispatch without one is the `default effort` row in Models; on opencode that default is `high`, passed as `provider/model#high`. On claude and agy the default is the starting level only: the agent picks another level within the CLI ladder by the difficulty of the unit without asking.

| cli | carry | levels |
| --- | --- | --- |
| claude | `@level` | low, medium, high, xhigh, max |
| opencode | `#variant` | low, medium, high, max |
| agy | `-<level>` id suffix | low, medium, high, xhigh |
