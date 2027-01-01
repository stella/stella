import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

export const SETTLEMENT_ACCOUNTS_MIGRATION =
  "20270101080151_settlement_accounts";

export const INVOICE_SETTLEMENT_CONSTRAINTS = [
  {
    tableName: "invoices",
    constraintName: "invoices_settlement_account_id_settlement_accounts_id_fk",
    introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  },
  {
    tableName: "invoices",
    constraintName: "invoices_settlement_scheme_check",
    introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  },
  {
    tableName: "invoices",
    constraintName: "invoices_settlement_account_type_check",
    introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const INVOICE_SETTLEMENT_CONSTRAINTS_VALIDATION = {
  name: "invoices_settlement_constraints",
  introducedBy: SETTLEMENT_ACCOUNTS_MIGRATION,
  needsIndexes: [],
  readCompletion: async (connection) => {
    for (const constraint of INVOICE_SETTLEMENT_CONSTRAINTS) {
      const status = await readConstraintCompletion({
        connection,
        tableName: constraint.tableName,
        constraintName: constraint.constraintName,
        repairName: constraint.constraintName,
      });
      if (status.type !== "complete") {
        return status;
      }
    }
    return { type: "complete" };
  },
  repair: async (connection, tables) =>
    await validateOnlineConstraints({
      connection,
      tables,
      constraints: INVOICE_SETTLEMENT_CONSTRAINTS,
    }),
} satisfies OnlineRepair;
