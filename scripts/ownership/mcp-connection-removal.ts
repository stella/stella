import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "mcp-connection-removal",
  capability: "Removing a person's connection to an MCP server",
  owner: ["apps/api/src/lib/mcp-upstream/connection-removal.ts"],
  summary:
    "The removal records the tokens it takes out, in the same transaction, so that the provider is asked to revoke them. A disconnect, a member who leaves, a deleted account and a removed connector all go through it. A deleted organization's tokens are handed to its deletion instead, for one attempt after the commit.",
  enforcement: {
    kind: "table-delete",
    specifiers: ["@/api/db/schema", "@/api/db/schema/mcp"],
    table: "mcpUserConnections",
    allowed: [],
  },
} as const satisfies OwnershipEntry;
