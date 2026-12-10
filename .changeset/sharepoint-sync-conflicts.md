---
"@stll/cli": patch
---

`capability sharepoint` gains `conflicts-list` and `conflicts-resolve`: list a document's versions that SharePoint did not take because its file changed or was locked, and decide each one (compared, kept_both or dismissed); both versions stay in the document's history. `conflicts-list` answers 50 conflicts a page, newest first; pass its `nextCursor` as `--cursor` for older ones. `links-push` now makes a changed file's content the document's current version at once and records a sync conflict for the refused version.
