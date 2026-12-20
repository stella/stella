import { MCP_CONNECTION_WRITE_POLICY_CONSTRAINTS } from "../mcp-connection-write-policy-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-mcp-connection-write-policy-constraint",
  introducedBy: "20261220035543_mcp_connection_write_policy",
  lifecycle: "pending",
  type: "constraints",
  values: [...MCP_CONNECTION_WRITE_POLICY_CONSTRAINTS],
} satisfies OnlineMigrationEntry;
