import { HIGH_VOLUME_TABLES } from "./high-volume-tables";

/** Tables whose access paths are checked by the query-plan registry. */
export const PLAN_GUARD_TABLES = [
  ...HIGH_VOLUME_TABLES,
  // Empty but for removals in progress; a report reads it every minute, also
  // when a backlog of them stands.
  "corpus_address_holds",
  // Every corpus change appends a row; the prune deletes from its stored
  // position up, and a page that read from the index start would walk every
  // entry earlier pages deleted and vacuum had not yet reclaimed.
  "corpus_change_log",
  "legislation_documents",
  "legislation_search_documents",
  // Not corpus-sized, but its retention purge reads it by age every day.
  "system_audit_runs",
  // Never pruned, and walked whole in pages every few minutes.
  "case_law_corpus_tombstones",
  // A generation's bookkeeping: the retired-history pages read both by
  // keyset, and a page that read from the range start would grow with every
  // row an earlier page deleted and vacuum had not yet reclaimed.
  "corpus_index_projection_delete_tasks",
  "corpus_index_projection_revisions",
] as const;
