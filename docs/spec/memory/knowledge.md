# Knowledge and the bank

## 1. Purpose and scope

The bank keeps facts that a later session would otherwise have to find out again.

This page covers finding a note, checking that the bank is sound, and sharing changes between machines.
It does not decide what is worth keeping; the [knowledge protocol](../../../prompts/protocol/knowledge.md) does.

## 2. Inputs and outputs

| Task | Takes | Gives |
| --- | --- | --- |
| Search | Search words and the knowledge notes | A ranked list of notes, each with its path, summary, match strength and an excerpt |
| Check | The whole bank, plus the framework prompts and guards it depends on | Errors, warnings, and the size of what each group's session loads |
| Sync | Changed bank files and the configured remote | A commit, the changes pulled and pushed, and the name of any file held back |

## 3. Constraints

These hold in every situation.

- A note or fact marked as no longer true never appears in search results.
- Note text is never sent to an embedding service on another machine.
- A detected secret is never committed by sync, and its value is never printed.
- Only one sync changes the bank at a time.
- A failed sync never discards local changes.
- Check never changes a file.

## 4. Behavior

### Search still answers when a part is down

| When | Then |
| --- | --- |
| Everything works | Results combine keyword and meaning matches. |
| A note changed since the last search | The new text is searched. |
| Nothing matches | The result says so. |
| The embedding service is down, slow or replies wrongly | Results use keywords only and say why. |
| The embedding service is not on this machine | Results use keywords only. |
| Only some notes have been embedded | Results say that the index is partial. A later search continues it. |
| The search index cannot be saved | Search warns and still answers. |
| The search index is damaged | It is rebuilt once with a warning. If that fails too, search reports an error. |

### Check separates errors from warnings

| When | Then |
| --- | --- |
| A required part is missing or invalid: a note's date, summary or source, a group's files, a protocol or role reference, a model table, or a guard | Check reports an error and fails. |
| A Markdown file contains a possible secret | Check fails and names the file, line and kind of secret. |
| A Markdown file cannot be read | Check reports an error. |
| A topic page is not named in its group guide, or a named page is missing | Check reports an error. |
| A note or summary is too long, a reference is out of date, a log has the wrong headings, or a group's session loads too much | Check warns. Warnings alone do not make it fail. |

### Sync shares what is safe

| When | Then |
| --- | --- |
| Files changed | They are committed, remote changes are pulled in, and the result is pushed. |
| A file contains a possible secret | That version is held back and named, and the working file stays as it is. Other files are shared. |
| Sync cannot inspect what it would commit | It stops before it commits or pushes anything. |
| Another sync is running | This one waits for a limited time, then skips and says so. |
| There is no remote | Changes are committed locally only. |
| Fetching or pushing fails | The commit stays local, and the next sync tries again. |
| Local and remote changes conflict | Sync stops, names the files and pushes nothing. Local changes are kept for someone to resolve by hand. |
| The bank is in the middle of a merge | Sync commits nothing until the merge is resolved. |
| Sync runs in the background | It returns at once and does not report a later failure. The next sync in the foreground shows the problem if it is still there. |
