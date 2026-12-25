# Step 2: sort

## Input
- The files of group {group}: `me.md`, `guide.md`, howto files, the dropped lines, and the bot's `SOUL.md` and `MEMORY.md`.
- Flagged lines: what step 1 kept, each with its lesson and the agent reply before it.
- Inbox lines: preferences an agent saved when the owner stated them.

## Judge
{lesson}

Use questions 1, 2 and 3; for question 3, use the files shown.
When in doubt on question 2 or 3, propose the line; the next step can look further.

## Do
Take the first case that fits:
1. It states a fact about a system, table, tool or process: `FACT`.
2. It fails question 1 or 2, is in the dropped lines, or a bot file limits or overrules it: `DROP`.
3. It fails question 3, or is a duty of the bot alone that a bot file holds: `REPEAT`.
4. It cannot be stated as a rule without guessing: `UNSURE`.
5. It conflicts with an older line: replace that line with `EDIT`, or remove it with `DELETE`.
6. Otherwise: propose it with `ADD`, or with `ME` when it holds for every repo.

How to word a proposed line:
- Use the narrowest wording that keeps exact names, paths and ids; never soften it.
- When the owner corrected how the agent worked, write the rule that would have prevented the mistake.

Where it goes:
- `guide.md`: needed in most sessions of the group. Keep the file under {guide_max_chars} characters.
- `howto/<file>.md`: needed for one topic. `guide.md` holds a pointer to it: `- When <situation>, read ~/bank/groups/{group}/howto/<file> first.`
- `me.md`: holds for every repo. The owner applies it.

## Output
Exactly one line per input line, in the order of the input, in one of these forms:
- `n | ADD | guide | <line>`
- `n | ADD | howto:<kebab-name>.md | <line>`
- `n | EDIT | guide | <old line> => <new line>`
- `n | EDIT | howto:<file>.md | <old line> => <new line>`
- `n | DELETE | guide | <line>`
- `n | DELETE | howto:<file>.md | <line>`
- `n | REPEAT | <existing line or lesson>`
- `n | ME | <line to propose for me.md>`
- `n | FACT | <fact the owner stated>`
- `n | UNSURE | <text the words do not settle>`
- `n | DROP`
