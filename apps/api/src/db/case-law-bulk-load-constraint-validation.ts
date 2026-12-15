import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The kind check migration 20261212231600_case_law_bulk_load_field_overlong
 * replaces NOT VALID to admit `field-overlong`, and migration
 * 20261215081204_case_law_bulk_load_replace replaces again for a replace
 * load's kinds. No existing row has a kind either adds, so validation has no
 * data work.
 */
export const CASE_LAW_BULK_LOAD_CONSTRAINTS = [
  {
    tableName: "case_law_bulk_load_exceptions",
    constraintName: "case_law_bulk_load_exceptions_kind_values",
  },
] as const satisfies readonly OnlineConstraintValidation[];

/**
 * The shard checks migration 20261215081204_case_law_bulk_load_replace adds
 * NOT VALID. Every existing shard inserts and counts no replaced or unchanged
 * decision, so validation has no data work.
 */
export const CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINTS = [
  {
    tableName: "case_law_bulk_load_shards",
    constraintName: "case_law_bulk_load_shards_counts",
  },
  {
    tableName: "case_law_bulk_load_shards",
    constraintName: "case_law_bulk_load_shards_writes",
  },
] as const satisfies readonly OnlineConstraintValidation[];

const validationsOf = (
  introducedBy: string,
  constraints: readonly OnlineConstraintValidation[],
) =>
  constraints.map(
    (constraint) =>
      ({
        introducedBy,
        name: constraint.constraintName,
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

export const CASE_LAW_BULK_LOAD_CONSTRAINT_VALIDATIONS = validationsOf(
  "20261212231600_case_law_bulk_load_field_overlong",
  CASE_LAW_BULK_LOAD_CONSTRAINTS,
);

export const CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINT_VALIDATIONS = validationsOf(
  "20261215081204_case_law_bulk_load_replace",
  CASE_LAW_BULK_LOAD_REPLACE_CONSTRAINTS,
);
