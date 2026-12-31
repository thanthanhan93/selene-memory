# Knowledge and the bank

The bank keeps knowledge that people and agents can find after a session ends.
Search reads knowledge notes.
Validation covers the wider bank, and sync shares changes that pass its safety checks.

## Find knowledge

Search returns ranked notes with a path, match information, and an excerpt.
An invalidated note does not appear, even if it is already indexed.
An invalidated fact does not appear in an excerpt or a match, and a note with no valid facts left does not appear.

| Condition | Observable result |
| --- | --- |
| The embedding service is down, too slow, or sends an invalid reply. | Search reports the fallback and still returns keyword matches. |
| The configured embedding service is not on the local machine. | Search sends it no note text and uses keyword search. |
| Embedding stops partway through indexing. | Search identifies the partial index. A later call can index the remaining notes. |
| The search cache is unwritable or corrupt. | Search warns and uses a temporary index or rebuilds the cache. A failed rebuild is reported. |

## Validate the bank

The bank check reports errors for invalid required notes, group files, protocol references, and guard declarations or fixtures.
It checks Markdown for possible secrets without printing their values.
It also warns about stale references and unusually large notes or session context.
Warnings alone do not fail the check.

## Sync

Sync commits local bank changes and shares them with the configured remote.
It does not publish a version of a file that fails the secret check.
It names the held file, leaves its working copy unchanged, and can sync unrelated safe changes.
If the preflight cannot inspect what would be staged, sync stops before staging, committing, or pushing anything.

Only one sync writes at a time.
If a sync cannot get the lock, changes remain for the next run.
A fetch or push failure leaves the local commit in place.
A replay conflict stops sync and preserves the local changes.
A background sync returns before the remote operation finishes and does not report a later failure to its caller.
