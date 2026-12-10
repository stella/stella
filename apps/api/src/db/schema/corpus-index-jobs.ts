/**
 * Vocabulary shared by the case-law and legislation index-job tables. Both
 * record the same append-only audit of search-index mutations, so the
 * operation and status sets are declared once here and feed both column types
 * and both check constraints.
 */

import { sql } from "drizzle-orm";

/**
 * What an index-job row records having done to the corpus.
 *
 * `redact` and `withdraw` both leave a document row holding no text, and
 * they are separate words because they mean opposite things about that
 * row. A redaction is a takedown: the row is tombstoned and nothing may
 * put text back on it, which is why a partial index over this column
 * reads `redact` rows as tombstones. A withdrawal says the stored text
 * was never the publisher's document; the row keeps its identity and its
 * stored payload, and a later parser may replay it into a document.
 */
export const CORPUS_INDEX_JOB_OPERATIONS = [
  "index",
  "delete",
  "redact",
  "rebuild",
  "withdraw",
] as const;

export type CorpusIndexJobOperation =
  (typeof CORPUS_INDEX_JOB_OPERATIONS)[number];

/** Terminal outcome of the recorded operation; jobs are logged after the fact. */
export const CORPUS_INDEX_JOB_STATUSES = ["succeeded", "failed"] as const;

export type CorpusIndexJobStatus = (typeof CORPUS_INDEX_JOB_STATUSES)[number];

export const CORPUS_INDEX_JOB_OPERATION_SQL_VALUES =
  CORPUS_INDEX_JOB_OPERATIONS.map((operation) => sql.raw(`'${operation}'`));

/**
 * The case-law trail adds `remove`: the removal of an erased decision row
 * whose erasure was an import rollback (`removeErasedCaseLawDecisionTx`).
 * The trail outlives the row, so the row's id stays on every record of what
 * left the corpus. Legislation has no such removal.
 */
export const CASE_LAW_INDEX_JOB_OPERATIONS = [
  ...CORPUS_INDEX_JOB_OPERATIONS,
  "remove",
] as const;

export type CaseLawIndexJobOperation =
  (typeof CASE_LAW_INDEX_JOB_OPERATIONS)[number];

export const CASE_LAW_INDEX_JOB_OPERATION_SQL_VALUES =
  CASE_LAW_INDEX_JOB_OPERATIONS.map((operation) => sql.raw(`'${operation}'`));

/**
 * Why a case-law decision was erased, recorded on each of its `redact` rows.
 * A publisher's takedown and an erasure of personal data are final; only an
 * import rolled back leaves a row that may be removed, so a fresh import of
 * the same record can write it again. Erasures recorded before the reason
 * existed carry none, and are not removable.
 */
export const CASE_LAW_ERASURE_REASONS = [
  "import_rollback",
  "personal_data",
  "takedown",
] as const;

export type CaseLawErasureReason = (typeof CASE_LAW_ERASURE_REASONS)[number];

export const CASE_LAW_ERASURE_REASON_SQL_VALUES = CASE_LAW_ERASURE_REASONS.map(
  (reason) => sql.raw(`'${reason}'`),
);

export const CORPUS_INDEX_JOB_STATUS_SQL_VALUES = CORPUS_INDEX_JOB_STATUSES.map(
  (status) => sql.raw(`'${status}'`),
);

/**
 * The status of a row whose operation went through. Such a row carries its
 * reason in `detail`; `error_message` is the failure of the row it sits on,
 * and both tables constrain the pair from this one declaration.
 */
const CORPUS_INDEX_JOB_SUCCEEDED_STATUS =
  "succeeded" as const satisfies CorpusIndexJobStatus;

export const CORPUS_INDEX_JOB_SUCCEEDED_SQL_VALUE = sql.raw(
  `'${CORPUS_INDEX_JOB_SUCCEEDED_STATUS}'`,
);

/**
 * The check each trail carries, by the table that carries it. Named here
 * because more than the table has to know it: the migration added it NOT
 * VALID, and the repair that moves the historical rows validates it by name
 * once none is left.
 */
export const CORPUS_INDEX_JOB_SUCCEEDED_CHECKS = {
  case_law_index_jobs: "case_law_index_jobs_succeeded_error_message",
  legislation_index_jobs: "legislation_index_jobs_succeeded_error_message",
} as const;
