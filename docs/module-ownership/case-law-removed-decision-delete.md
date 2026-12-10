# Deleting a removed case-law decision's record

Generated from `scripts/ownership/case-law-removed-decision-delete.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                         | Owner | Enforcement                              | Summary                                                                                                                             |
| ---------------------------------------------------------------------------------- | ----- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `case-law-removed-decision-delete` — Deleting a removed case-law decision's record |       | delete rows of `caseLawRemovedDecisions` | A removed decision's record is never deleted: dropping it would show the copies that name the decision again. No module deletes it. |
