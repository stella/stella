import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "legal_list_verification_runs";
const CONSTRAINT_NAME = "legal_list_verification_runs_error_code_check";

export const LIST_VERIFICATION_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

export const LIST_VERIFICATION_CONSTRAINT_VALIDATION = {
  introducedBy: "20261005120300_list_verification_access_revoked",
  name: CONSTRAINT_NAME,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: TABLE_NAME,
      constraintName: CONSTRAINT_NAME,
      repairName: CONSTRAINT_NAME,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: LIST_VERIFICATION_CONSTRAINTS,
    }),
} satisfies OnlineRepair;
