import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261129120000_invoice_credited_lines";

/**
 * The credited-line foreign key and the two widened line checks migration
 * 20261129120000_invoice_credited_lines adds NOT VALID. Every stored line has
 * a NULL `credited_line_id` and an earlier source, so existing rows pass.
 */
export const INVOICE_CREDITED_LINE_CONSTRAINTS = [
  {
    tableName: "invoice_lines",
    constraintName: "invoice_lines_credited_line_fk",
  },
  { tableName: "invoice_lines", constraintName: "invoice_lines_source_check" },
  {
    tableName: "invoice_lines",
    constraintName: "invoice_lines_source_reference_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const INVOICE_CREDITED_LINE_CONSTRAINT_VALIDATIONS =
  INVOICE_CREDITED_LINE_CONSTRAINTS.map(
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
