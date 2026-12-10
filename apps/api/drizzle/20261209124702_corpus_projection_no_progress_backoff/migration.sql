SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Count, per projection state, the passes in a row that took its work without
-- progress (a reservation handed back), so its uncharged backoff doubles. The
-- column's constant default needs no table rewrite. The checks are replaced
-- under their own names and added NOT VALID: the table grows with the corpus,
-- and the online constraint validation scans it outside this migration. Every
-- existing row holds 0 and an older failure kind, so each row the old checks
-- admitted is admitted still.
ALTER TABLE "corpus_index_projection_states"
  ADD COLUMN "no_progress_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint

ALTER TABLE "corpus_index_projection_states"
  ADD CONSTRAINT "corpus_index_projection_states_no_progress_attempts_nonnegative"
    CHECK ("no_progress_attempts" >= 0) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Drops only the failure-kind check immediately replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "corpus_index_projection_states"
  DROP CONSTRAINT "corpus_index_projection_states_failure_kind_values";--> statement-breakpoint

ALTER TABLE "corpus_index_projection_states"
  ADD CONSTRAINT "corpus_index_projection_states_failure_kind_values"
    CHECK (
      "last_failure_kind" IS NULL
      OR "last_failure_kind" IN (
        'payload_unavailable',
        'revision_too_large',
        'document_language_undeclared',
        'canonical_input_mismatch',
        'canonical_invalid',
        'append_unknown',
        'append_rejected',
        'append_transient',
        'handed_back'
      )
    ) NOT VALID;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Drops only the work-shape check immediately replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "corpus_index_projection_states"
  DROP CONSTRAINT "corpus_index_projection_states_work_shape";--> statement-breakpoint

ALTER TABLE "corpus_index_projection_states"
  ADD CONSTRAINT "corpus_index_projection_states_work_shape"
    CHECK (CASE "work_status"
      WHEN 'eligible' THEN
        "retry_not_before" IS NULL
        AND "failure_attempts" = 0
        AND "no_progress_attempts" = 0
        AND "last_failure_kind" IS NULL
        AND "last_failure_message" IS NULL
      WHEN 'retry_scheduled' THEN
        "retry_not_before" IS NOT NULL
        AND (
          ("failure_attempts" = 0
            AND "last_failure_kind" IN ('append_unknown', 'append_rejected', 'append_transient', 'handed_back')
            AND "last_failure_message" IS NOT NULL)
          OR ("failure_attempts" > 0
            AND "last_failure_kind" IS NOT NULL
            AND "last_failure_message" IS NOT NULL)
        )
      WHEN 'repair_scheduled' THEN
        "retry_not_before" IS NULL
        AND "failure_attempts" = 0
        AND "no_progress_attempts" = 0
        AND "last_failure_kind" IS NULL
        AND "last_failure_message" IS NULL
      WHEN 'blocked' THEN
        "retry_not_before" IS NULL
        AND "failure_attempts" > 0
        AND "last_failure_kind" IS NOT NULL
        AND "last_failure_message" IS NOT NULL
      ELSE false
    END) NOT VALID;
