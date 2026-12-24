# Refactor or sweep

Read when the owner asks for a refactor or a sweep (finding and fixing unnamed problems across a scope).
The pstack Refactoring playbook owns how to change code (pin behavior, small steps); this file adds what a sweep changes.

## Scope

- Treat the code in scope as yours to redesign as if starting fresh, judging as its long-term maintainer would.
- Look beyond the items the owner names for broken, inconsistent, repeated, inefficient or unused code.
- The project's spec records the current design and does not bind the refactor: rewrite any entry a better design replaces.
- Remove a feature or a trust-boundary check only after the owner chooses to.

## Finishing

- List every item and behavior change you did not make, with its evidence and your recommendation.
- Record in-scope design decisions in the project's spec.
- Run a code review (`/code-review` when available); fix each confirmed finding.
- Delete code and tests that neither the spec nor these rules need, including tests with no unique coverage.
