import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const TABLE_NAME = "invoices";
const CONSTRAINT_NAME = "invoices_corrects_invoice_fk";

/**
 * The reference migration 20261208104625_invoice_corrections adds NOT VALID.
 * It only constrains the column that migration adds, so existing rows
 * already pass.
 */
export const INVOICE_CORRECTION_CONSTRAINTS = [
  { tableName: TABLE_NAME, constraintName: CONSTRAINT_NAME },
] as const satisfies readonly OnlineConstraintValidation[];

export const INVOICE_CORRECTION_CONSTRAINT_VALIDATION = {
  introducedBy: "20261208104625_invoice_corrections",
  name: CONSTRAINT_NAME,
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
      constraints: INVOICE_CORRECTION_CONSTRAINTS,
    }),
} satisfies OnlineRepair;
