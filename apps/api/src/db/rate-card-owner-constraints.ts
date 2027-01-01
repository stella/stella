import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The owner checks and the client references that migration
 * 20261129130000_firm_client_rate_cards adds NOT VALID. Every existing row
 * reads the constant `matter` scope default and keeps its matter, so it
 * already passes; there is no data work, only the validation.
 */
export const RATE_CARD_OWNER_CONSTRAINTS = [
  {
    tableName: "billing_codes",
    constraintName: "billing_codes_scope_owner_check",
    introducedBy: "20261129130000_firm_client_rate_cards",
  },
  {
    tableName: "rate_tables",
    constraintName: "rate_tables_scope_owner_check",
    introducedBy: "20261129130000_firm_client_rate_cards",
  },
  {
    tableName: "rate_tables",
    constraintName: "rate_tables_client_id_contacts_id_fk",
    introducedBy: "20261129130000_firm_client_rate_cards",
  },
  {
    tableName: "rate_tables",
    constraintName: "rate_tables_client_organization_fk",
    introducedBy: "20261129130000_firm_client_rate_cards",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const RATE_CARD_OWNER_CONSTRAINT_VALIDATIONS =
  RATE_CARD_OWNER_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: constraint.introducedBy,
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
