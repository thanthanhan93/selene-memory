---
name: gemini-research
description: "Research questions, external documentation, library comparisons, or second-opinion analysis via the Gemini macOS app. Use when an agent needs web-grounded or long-form research without consuming Antigravity quota."
---

# Gemini Research

Run `tools/ask-gemini/ask-gemini.mjs` (or `scripts/ask-gemini.mjs` from this skill directory) to query the Gemini macOS app in the background and read its answer on stdout.

## Usage

Pass the prompt as an argument or on stdin:

```sh
node tools/ask-gemini/ask-gemini.mjs --model neon "Compare SQLite FTS5 vs Tantivy for small local corpora."
```

```sh
cat <<'EOF' | node tools/ask-gemini/ask-gemini.mjs --model hydrogen
<self-contained research prompt>
EOF
```

- `--model neon|hydrogen`: chooses the Gemini model; defaults to `neon`.
- `--timeout <ms>`: overrides the response wait timeout.
- Exit codes: `0` prints the answer to stdout; non-zero prints one actionable line to stderr (not running, no window, not signed in, quota reached, timeout, lock busy, or model unavailable).

## Packing the Prompt

Gemini cannot read your workspace, git history, or local files, so every prompt must stand alone:

1. State the exact question and the decision it informs.
2. Include relevant constraints (language, runtime versions, architecture, or target platform).
3. Paste any short code snippets, error messages, or schema shapes Gemini needs to reason about.
4. Specify the output format (comparison table, numbered trade-offs, or concise citations).

## Limits

- **No repo access**: Gemini sees only what you put in the prompt.
- **Consumer macOS app**: requires the Gemini desktop app to be running, open in a window, and signed in.
- **Serial access**: a lock allows one query at a time so concurrent sessions do not type into the same window.
- **No Deep Research or account switching**: runs a single normal chat turn on the signed-in account; on usage limit, switch account in the Gemini app (Account and settings) and rerun.
- **Background only**: never bring the Gemini window forward or use `--restore-window`.
