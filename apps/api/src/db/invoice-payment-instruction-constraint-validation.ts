import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/** Existing invoices have a null instruction, so all pass this check. */
export const INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT = {
  tableName: "invoices",
  constraintName: "invoices_payment_instruction_check",
  introducedBy: "20261230072351_invoice_payment_instruction",
} as const satisfies OnlineConstraintValidation & { introducedBy: string };

export const INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT_VALIDATION = {
  name: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.constraintName,
  introducedBy: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.introducedBy,
  needsIndexes: [],
  readCompletion: async (connection) =>
    await readConstraintCompletion({
      connection,
      tableName: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.tableName,
      constraintName: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.constraintName,
      repairName: INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT.constraintName,
    }),
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: [INVOICE_PAYMENT_INSTRUCTION_CONSTRAINT],
    }),
} satisfies OnlineRepair;
