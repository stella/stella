---
"@stll/cli": minor
---

`stella document delete` takes `--confirmed-unsaved-text`. When people have unpublished changes in the document or version, the command deletes nothing and answers `unsaved_text_would_end` with their names, what becomes of the changes, and the value that confirms the deletion.
