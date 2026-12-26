import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "mcp-connector-removal",
  capability: "Removing an organization's MCP connector",
  owner: ["apps/api/src/lib/mcp-upstream/connector-removal.ts"],
  summary:
    "Members' connections go with their connector, so the owner removes them first through `removeMcpConnections`, which records their tokens for revocation, and then the connector, in one transaction.",
  enforcement: {
    kind: "table-delete",
    specifiers: ["@/api/db/schema", "@/api/db/schema/mcp"],
    table: "mcpConnectors",
    allowed: [],
  },
} as const satisfies OwnershipEntry;
