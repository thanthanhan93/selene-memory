---
name: overview
description: Write or rewrite a project's pointer overview note in the memory bank. Run only on /overview.
argument-hint: "[project] Docs, links, or relations to include"
disable-model-invocation: true
---

Target `<project>` = first argument (bank project name, the checkout folder name), defaulting to the current repo's project.
`/overview` writes the bank note about what lies outside the repo; `/map` writes `docs/map.md` in the repo about its code.
Legacy overviews are converted one at a time, by `/overview`, when the user works in that project; never in batch.
`bank` below means `node "${BANK_FRAMEWORK:-$HOME/.config/luna-bank/framework}/bin/bank.mjs"`.

First Read the `knowledge.md` path the Memory bank protocol names; its Overview note section holds the template and all note rules.

1. **Input.** Take what the user gives first: docs, links, or a relation "A relates to B".
2. **Read.** Read the project's existing overview note, repo `README` / `AGENTS.md` / `CLAUDE.md` / `docs/map.md`, repo `docs/` and the project's docs in the bank.
   No local checkout: read the remote with `gh` or ask the user.
3. **Relations.** For a relation A-B: read B's overview, run `bank search B`, and find in A's checkout where A uses B; still unclear: ask the user.
   Write `Related` in both A and B per `knowledge.md` Overview note.
4. **Draft and gaps.** Draft per `knowledge.md` Overview note.
   Mark gaps; ask the user about each gap one question at a time (external docs, Related, aliases); explore where the user points.
5. **Split.** Split every non-pointer line out of Purpose and sections: for an explaining fact that passes the knowledge test (`~/.config/luna-bank/framework/prompts/protocol/knowledge.md`), run `bank search` for it first, then update the matching note or write a new one in `knowledge/<project>/<slug>.md`; a fact about the project's own code or design goes to its docs (`knowledge.md` Where behaviour facts live); drop task state and lines duplicating `docs/map.md`.
   Splitting happens only in `/overview`, never in a session.
6. **Approve, write, log.** Show the diff of `overview.md` (and B's) plus the split list (`to note <path>` / `dropped: <why>`) for approval; write only after approval.
   Then update the session log per `/log`, ending the `Done:` line with `(bank: knowledge/<project>/overview.md)` (plus any split or related paths).
