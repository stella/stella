import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * The failure-kind check, which migration
 * 20261119180000_corpus_projection_document_language_failure first replaced
 * NOT VALID, and 20261124100000_corpus_projection_canonical_mismatch_failure
 * 20261208061432_corpus_projection_canonical_invalid_failure and
 * 20261209124702_corpus_projection_no_progress_backoff replaced again: the
 * table grows with the corpus, and a validating scan does not fit a
 * migration's statement budget. Each replacement admits every kind the check
 * it replaces admitted, so every row satisfies it already and there is no
 * data work, only the validation. The newest replacement introduces it.
 *
 * The same migration added the no-progress count, its non-negative check, and
 * a work shape that holds it at 0 while a state is eligible or scheduled for
 * repair: every row holds the column's default 0, so those checks need only
 * their validation too.
 */
export const CORPUS_PROJECTION_DOCUMENT_LANGUAGE_CONSTRAINTS = [
  {
    tableName: "corpus_index_projection_states",
    constraintName: "corpus_index_projection_states_failure_kind_values",
    introducedBy: "20261209124702_corpus_projection_no_progress_backoff",
  },
  {
    tableName: "corpus_index_projection_states",
    constraintName:
      "corpus_index_projection_states_no_progress_attempts_nonnegative",
    introducedBy: "20261209124702_corpus_projection_no_progress_backoff",
  },
  {
    tableName: "corpus_index_projection_states",
    constraintName: "corpus_index_projection_states_work_shape",
    introducedBy: "20261209124702_corpus_projection_no_progress_backoff",
  },
] as const satisfies readonly (OnlineConstraintValidation & {
  introducedBy: string;
})[];

export const CORPUS_PROJECTION_DOCUMENT_LANGUAGE_CONSTRAINT_VALIDATIONS =
  CORPUS_PROJECTION_DOCUMENT_LANGUAGE_CONSTRAINTS.map(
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
