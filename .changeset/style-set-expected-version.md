---
"@stll/cli": minor
---

The API contract for replacing a style set's source requires `expectedUpdatedAt`, the `updatedAt` read with the style set. A style set changed since is refused with `version_conflict`.
