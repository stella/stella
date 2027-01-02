import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261210184104_invoice_corrections";

/**
 * The references migration 20261210184104_invoice_corrections adds NOT
 * VALID. Each constrains only a column that migration adds, and the
 * allocation owner backfill writes only ids of existing invoices, so every
 * row already passes; there is no data work, only the validation.
 */
export const INVOICE_CORRECTION_CONSTRAINTS = [
  {
    tableName: "invoices",
    constraintName: "invoices_corrects_invoice_fk",
  },
  {
    tableName: "number_series_allocations",
    constraintName: "number_series_allocations_invoice_fk",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const INVOICE_CORRECTION_CONSTRAINT_VALIDATIONS =
  INVOICE_CORRECTION_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: INTRODUCED_BY,
        needsIndexes: [],
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        // VALIDATE takes SHARE UPDATE EXCLUSIVE, so writers keep going while
        // it scans.
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
