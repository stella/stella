# Deciding in SQL whether a stored decision was read in full

Generated from `scripts/ownership/stored-decision-read-in-full.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                                  | Owner                                         | Enforcement                                                       | Summary                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stored-decision-read-in-full` — Deciding in SQL whether a stored decision was read in full | `apps/api/src/lib/case-law/stored-payload.ts` | literal pattern `\u1680\u2000\u2001\u2002` (plus 2 allowed files) | One predicate says whether a stored decision was read in full, in both storage modes. SQL that trims stored text the way the ingestion read check trims it is spelled only there. |
