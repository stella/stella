---
"@stll/cli": minor
---

`read_statute` answers `pendingChanges` and each version's `amendedBy` with a list that always states its `coverage`. `not-tracked`, with a null `observedAt`, means no amendment data was read for the act; it replaces a null answer.
