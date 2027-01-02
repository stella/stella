import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "mcp_user_connections";
const INTRODUCED_BY = "20261220035543_mcp_connection_write_policy";

/**
 * The write_policy check migration 20261220035543_mcp_connection_write_policy
 * adds NOT VALID. Every existing row receives the column default
 * `ask_before_writing`, so validation has no data work.
 */
export const MCP_CONNECTION_WRITE_POLICY_CONSTRAINTS = [
  "mcp_user_connections_write_policy_check",
].map((constraintName) => ({
  tableName: TABLE_NAME,
  constraintName,
})) satisfies readonly OnlineConstraintValidation[];

export const MCP_CONNECTION_WRITE_POLICY_CONSTRAINT_VALIDATIONS =
  MCP_CONNECTION_WRITE_POLICY_CONSTRAINTS.map(
    (constraint) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: constraint.constraintName,
        needsIndexes: [],
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
