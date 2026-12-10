# Taking the citation graph gate

Generated from `scripts/ownership/citation-graph-gate.ts`. See [Module ownership](../module-ownership.md).

| Capability                                             | Owner                                   | Enforcement                                                                                                                                        | Summary                                                                                                                                               |
| ------------------------------------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `citation-graph-gate` — Taking the citation graph gate | `apps/api/src/lib/db/aggregate-lock.ts` | import `lockCitationGraphGate`, `lockCitationGraphGateWithin`, `tryLockCitationGraphGate` from `@/api/lib/db/aggregate-lock` (plus 1 allowed file) | The gate's lock statements live with every other advisory lock. Only the graph owner takes the gate, so every admitted transaction carries its brand. |
