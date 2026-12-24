# Reading AI availability from the server in the web app

Generated from `scripts/ownership/web-ai-availability-endpoint.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                              | Owner                                                | Enforcement                                               | Summary                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web-ai-availability-endpoint` — Reading AI availability from the server in the web app | `apps/web/src/lib/organization/ai-config-queries.ts` | literal pattern `^ai-availability$` (plus 1 allowed file) | One query reads the endpoint, so a page asks once and every control sees the same answer. An AI action does not read the query either: see `web-ai-availability`. |
