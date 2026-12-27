---
"@stll/cli": minor
---

The API contract for storing an edited file as a new document version requires `expectedFieldId`, the file it was made from. A document changed since is refused with `version_conflict`. `stella upload --entity-id` is unaffected.
