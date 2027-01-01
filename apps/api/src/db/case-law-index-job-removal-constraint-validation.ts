import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { MigrationOwnedOnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261210161033_case_law_index_job_removal_record";

/**
 * The checks migration 20261210161033_case_law_index_job_removal_record adds
 * NOT VALID on the case-law index-job trail. Each reads only the columns the
 * same migration adds, NULL on every stored row, and no stored row is a
 * `remove`, so validation has no data work.
 */
export const CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT = {
  tableName: "case_law_index_jobs",
  constraintName: "case_law_index_jobs_erasure_reason_values",
} as const satisfies OnlineConstraintValidation;

export const CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT = {
  tableName: "case_law_index_jobs",
  constraintName: "case_law_index_jobs_removal_shape",
} as const satisfies OnlineConstraintValidation;

const validation = (constraint: OnlineConstraintValidation) =>
  ({
    introducedBy: INTRODUCED_BY,
    name: constraint.constraintName,
    needsIndexes: [],
    readCompletion: async (connection) =>
      await readConstraintCompletion({
        connection,
        ...constraint,
        repairName: constraint.constraintName,
      }),
    repair: async (connection, tables) =>
      await validateOnlineConstraints({
        connection,
        tables,
        constraints: [constraint],
      }),
  }) satisfies MigrationOwnedOnlineRepair;

export const CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT_VALIDATION =
  validation(CASE_LAW_INDEX_JOB_ERASURE_REASON_CONSTRAINT);

export const CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT_VALIDATION =
  validation(CASE_LAW_INDEX_JOB_REMOVAL_SHAPE_CONSTRAINT);
