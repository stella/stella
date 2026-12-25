# Removing a person's connection to an MCP server

Generated from `scripts/ownership/mcp-connection-removal.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                 | Owner                                                 | Enforcement                         | Summary                                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp-connection-removal` — Removing a person's connection to an MCP server | `apps/api/src/lib/mcp-upstream/connection-removal.ts` | delete rows of `mcpUserConnections` | The removal records the tokens it takes out, in the same transaction, so that the provider is asked to revoke them. A disconnect, a member who leaves, a deleted account and a removed connector all go through it. |
