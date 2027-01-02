import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "seller_profiles";
const CONSTRAINT_NAME = "seller_profiles_logo_check";

/**
 * The logo check migration 20261208082052_seller_profile_logo adds NOT VALID.
 * It only constrains the columns that migration adds, so existing rows
 * already pass.
 */
export const SELLER_PROFILE_LOGO_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

export const SELLER_PROFILE_LOGO_CONSTRAINT_VALIDATION = {
  introducedBy: "20261208082052_seller_profile_logo",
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
      constraints: SELLER_PROFILE_LOGO_CONSTRAINTS,
    }),
} satisfies OnlineRepair;
