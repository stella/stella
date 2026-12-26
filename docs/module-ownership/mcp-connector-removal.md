# Removing an organization's MCP connector

Generated from `scripts/ownership/mcp-connector-removal.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                         | Owner                                                | Enforcement                    | Summary                                                                                                                                                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp-connector-removal` — Removing an organization's MCP connector | `apps/api/src/lib/mcp-upstream/connector-removal.ts` | delete rows of `mcpConnectors` | Members' connections go with their connector, so the owner removes them first through `removeMcpConnections`, which records their tokens for revocation, and then the connector, in one transaction. |
