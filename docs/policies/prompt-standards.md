# Prompt standards

Lessons from writing prompts.
Read before editing text an agent reads; check the diff against them when done.

## What to write

1. **Removing A means deleting A.**
   When the owner drops or rejects A, delete its text, then grep for its other mentions and delete those.
   The new text, definitions included, reads as if A had never been there.
   - Wrong: "The bot sends `bank group inbox` and holds no copy of the group protocol."
   - Right: "The bot sends `bank group inbox`."

   Keep a "not" when the reader would get it wrong without it: "fix with a commit on top, never amend"; "`MEMORY_BANK`: the bank folder, not the repo checkout".

2. **Write a line only if it changes what the reader does.**
   Keep a constraint whose violation caused harm; delete one that was broken harmlessly.
   History and background go to the PR or the log.
   - Wrong: "The presets changed, so pick the CLI from the `Presets` table."
   - Right: "Pick the CLI from the `Presets` table."

3. **Convert old data instead of adding a fallback for it.**
   When old data does not fit the new instruction, convert it in the same change; the prompt describes only the new shape.
   - Wrong: "Use the `repos` array in `group.json`; if it has no `repos`, treat the folder as the repo."
   - Right: "Use the `repos` array in `group.json`." The `group.json` files without one get it in the same change.

## Where to write it

4. **Say each thing once.**
   One line in one file owns it; another file that needs it names the owner.
   Before replacing text with a pointer, open the owner and confirm the text is there.
   - Wrong: `prompts/group-protocol.md` and a group guide both say "Never commit, push or reset git in the bank."
   - Right: `prompts/group-protocol.md` says it.

5. **Put an instruction where the reader is when they need it.**
   A step used at one moment goes in the file loaded at that moment.
   Text every session loads holds what any session may need.
   - Wrong: the steps to write a knowledge note sit in `CLAUDE.md`.
   - Right: they sit in `prompts/protocol/knowledge.md`, which the agent reads when it writes a note.

6. **Write `Read <file>` at the step that needs the file.**
   Naming a file does not make the agent open it.
   - Wrong: "Format per `log.md`."
   - Right: "Read `${BANK_REF}/log.md`, then write the log."

## How to edit

7. **Open with the condition, then the verb.**
   One instruction per bullet.
   - Wrong: "Run the tests and fix the lint errors, if this is the final head."
   - Right: "On the final head: run the tests." and "On the final head: fix the lint errors."

8. **Read before adding.**
   Read the whole file and the files its reader loads with it.
   Skip a point already there; when the new line contradicts an old one, fix both in the same change.
   When a reader misread a line, rewrite that line instead of adding one that explains it.
   - Wrong: adding "never point `bank sync` at the real `~/bank`" to `CLAUDE.md` when `CLAUDE.md` already says "tests and manual runs use a temp HOME and a temp MEMORY_BANK".
   - Right: replacing the old line with "tests and manual runs use a temp HOME and a temp MEMORY_BANK, never the real `~/bank`".

## Special cases

9. **Offer an optional ability as an ability.**
   - Wrong: "Run `bank group inbox` before replying."
   - Right: "You can run `bank group inbox` when the owner states a preference for future work."

10. **Keep settled text whole.**
    When text the owner settled exceeds a context limit, ask the owner: raise the limit or cut the text.
    - Wrong: shortening three settled rules to get under the limit.
    - Right: "These rules exceed the limit by 300 tokens: raise it, or cut which one?"
