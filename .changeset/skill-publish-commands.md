---
"@stll/cli": minor
---

Edits of a published skill are kept as unpublished changes until `stella capability skills publish` makes them available to everyone who uses the skill. `stella capability skills draft-delete` discards them, and `stella capability skills get` reads either state. Every read and write of a skill returns `copyVersion`, which names the text and files it saw; commands that change a skill take it as `expectedCopyVersion` in place of `expectedUpdatedAt`.
