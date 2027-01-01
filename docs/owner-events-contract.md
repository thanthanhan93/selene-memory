# Owner Events Contract (v1)

SM-43 defines the versioned contract for identifying one real owner event once across sources (`claude`, `opencode`, `agy`, `inbox`) while keeping per-group processing state independent.

## Event Shape (`OWNER_EVENT_VERSION = 1`)

Built by `buildOwnerEvent()` in `bin/entity/owner-events.ts`:

- `version`: `1`
- `sourceId`: `${source}:${session ?? 'unknown'}:${sourceEventId}`
- `source`: `'claude' | 'opencode' | 'agy' | 'inbox'`
- `sourceEventId`: original source event ID (Claude `uuid`/`id`, OpenCode `session_message.id`, agy `id`/`event_id`/`step:<n>`, inbox `inbox:<uuid>`, or `line:<n>` fallback)
- `batchId`: batch-local identifier (`1`, `2`, ... or `i1`, `i2`, ...)
- `provenance`: `'owner' | 'machine' | 'unknown'`
- `provenanceReason`: short classification reason (for example `human_origin`, `dispatch_header`, `transcript_user`, `turn_origin_human`, `turn_origin_machine`, `origin_non_human`, `unknown`)
- `at`: ISO timestamp string or `null` when unknown
- `session`: session/conversation identifier string or `null`
- `repo`: repository or working directory path or `null`
- `groups`: sorted unique array of group names entitled to process the event
- `evidenceRef`: deterministic opaque reference `ev:<16-hex>` derived from SHA-256 of `sourceId`
- `hasReply`: boolean indicating whether a preceding assistant reply is available
- `groupState`: map of `{ [groupName]: 'pending' | 'scanned' | 'applied' | 'failed' | 'skipped' }`

## Invariants

- Distinct events with identical message text in the same minute both survive; text and minute alone never identify a duplicate.
- A message copied into a forked or resumed session is the same event as the original: the same source, exact timestamp and text count once, even when the copies have different `sourceId` values.
- Provenance is classified per event, not by banning an entire session or enforcing a minimum message length.
- Inbox items deduplicate against chat events only when `sourceLink` matches a verified `sourceId` or (`session` + `sourceEventId`).
- When multiple groups run together in `runLearn`, a mirrored event sharing the same `sourceId` is scanned once and its scan result is routed to every eligible group.
- On partial group failure, successful groups commit their cursor/seen set/`events-state.json` entry (`applied`) and clear their processed inbox items; failed groups keep their cursor, mark `events-state.json` as `failed`, and keep unprocessed inbox items.

## Local Unsynced Storage

All private event payloads and event-level state live under `<bank>/.cache/` (protected by `.cache/.gitignore` = `*\n`):

- `<bank>/.cache/owner-evidence/<16-hex>.json`: local evidence payload written atomically with mode `0o600` (`version`, `sourceId`, `evidenceRef`, `msg`, `before`, `repo`, `session`, `at`, `sourceEventId`, `meta`).
- `<bank>/.cache/group-learn/events-state.json`: per-group event processing state keyed by `sourceId`. Contains only `evidenceRef` and per-group `{ state, at, repeatChecked?, eventAt?, errorCode? }` — never raw message text or reply text. `at` is processing time; `eventAt` is the original event time used for report windows.

## Existing Text-Storage Boundary (SM-44, updated SM-102)

The current bank `.gitignore` ignores these files locally, so they are not committed by default:

- `groups/*/inbox.jsonl`
- `groups/learn/*.jsonl` (`ownerWords` and `agentReply`)

`groups/*/cases.jsonl` is shared between machines. Since SM-102 it holds only canonical `{ "rule", "date" }` rows with no owner words. `bank sync` normalizes canonical and legacy dropped rows to that shape and force-adds the file even when the bank `.gitignore` lists it. A row it cannot verify (invalid JSON, undated, legacy `active`, or a legacy dropped row with no lesson) makes sync refuse the whole file: the file is left untouched, kept local, and reported. Readers accept canonical rows and legacy dropped rows; a legacy `active` row is never read as a rejected rule.

Never rely on bank `.gitignore` to protect new private writes. The remaining local files store owner/reply text today for compatibility with `plugin/` (Học UI) and existing tests until SM-44 migrates the reader, and should be treated as a potential sync boundary if ignore rules change. All new private event payloads must live only in `<bank>/.cache/owner-evidence/` (mode `0o600`, inside `.cache/` with `.cache/.gitignore` = `*\n`).
