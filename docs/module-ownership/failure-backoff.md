# Case-law ingestion retry delays

Generated from `scripts/ownership/failure-backoff.ts`. See [Module ownership](../module-ownership.md).

| Capability                                          | Owner                                         | Enforcement                                                                                                      | Summary                                                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `failure-backoff` — Case-law ingestion retry delays | `packages/legal-atlas/src/failure-backoff.ts` | import `@stll/legal-atlas/failure-backoff`, `packages/legal-atlas/src/failure-backoff.ts` (plus 5 allowed files) | The shared failure ladder owns the retry classes, ceilings, and delay calculation. The runner uses the same fast and hourly delays for its polling cadences. |
