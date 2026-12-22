import { MCP_CONNECTION_WRITE_POLICY_CONSTRAINT_VALIDATIONS } from "../mcp-connection-write-policy-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-mcp-connection-write-policy-constraint-validation",
  introducedBy: "20261220035543_mcp_connection_write_policy",
  lifecycle: "pending",
  type: "repairs",
  values: [...MCP_CONNECTION_WRITE_POLICY_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;
