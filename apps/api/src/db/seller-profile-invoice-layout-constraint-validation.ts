import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "seller_profiles";
const CONSTRAINT_NAME = "seller_profiles_invoice_layout_check";

/**
 * The layout check migration 20261207130000_seller_profile_invoice_layout
 * adds NOT VALID. Existing rows read the column's 'clarity' default, so they
 * already pass.
 */
export const SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

export const SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINT_VALIDATION = {
  introducedBy: "20261207130000_seller_profile_invoice_layout",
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
      constraints: SELLER_PROFILE_INVOICE_LAYOUT_CONSTRAINTS,
    }),
} satisfies OnlineRepair;
