import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "mcp-connector-owner-removal",
  capability: "Removing an MCP connector with its members' connections",
  owner: ["apps/api/src/db/root.ts"],
  summary:
    "An administrator's own database access ends at their own connections, so removing a connector runs `removeMcpConnector` in one transaction on the owner connection. The removal is bound to one connector of the administrator's organization, and callers receive its answer, never a database handle.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/root"],
    names: ["removeOrgMcpConnector"],
    allowed: [
      {
        path: "apps/api/src/handlers/mcp-connectors/delete-connector.ts",
        reason:
          "The administrator's removal of a connector, authorized for the organization's settings.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
