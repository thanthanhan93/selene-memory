# Step 1: scan

## Input
Messages the owner sent to a coding agent, one JSON object per line: `n` (number), `repo`, `before` (the agent reply just before), `msg` (the owner's words).

## Judge
{lesson}

Use questions 1 and 2 only; the next step has the files for questions 3 and 4.
When in doubt, flag the message.

## Do
- Flag a message that corrects how the agent worked, states a rule or limit, gives a recommendation, or repeats a point.
- Flag a question when it does one of these.
- Skip every other message.

## Output
One line per flagged message: `<n> | <owner words> | <narrowest lesson>`
- Use each `n` once; put several points of one message on its one line.
- Output only these lines, or `NONE` when nothing is flagged.
