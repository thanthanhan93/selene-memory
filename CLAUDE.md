# selene-memory

Group memory bank CLI: group context, inbox and lesson drop, search, check, sync, session logs, context check and guards.

## Commands

- Tests: `npm test`
- Lint: `node_modules/.bin/eslint .`
- Type check: `node_modules/.bin/tsc -p jsconfig.json --typeRoots "$PWD/node_modules/@types" --types node`

## Standards

- Before searching the code for where a task lives: Read `docs/map.md`.
- Before removing or replacing something, or proposing to: Read `docs/decisions.md`.
- Before editing prompts or this file: Read `docs/policies/prompt-standards.md`.
- Before editing code (`bin/`, `tools/`) or tests: Read `docs/policies/coding-standards.md`.
- Before editing `hooks/` or `adapters/`: Read `docs/policies/hook-standards.md`.
- Before changing or adding a guard: Read `prompts/protocol/guard.md`.

## Safety

- Tests and manual runs use a temp HOME and a temp MEMORY_BANK.
- Never point `bank sync` at the real `~/bank`.
- Fixtures use synthetic text only.
