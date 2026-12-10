-- requires: 20261210131702_case_law_removed_decisions
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The case-law index-job trail is the append-only record of what left the
-- corpus, so it outlives the decision rows it names: its decision key no
-- longer cascades. The column and its indexes stay; a removed id stays
-- meaningful through case_law_removed_decisions. Rollback re-adds the key
-- NOT VALID, which every row written while the decision existed satisfies.
-- stella-migration-safety: reviewed drop-constraint - drops only the cascading decision key; the trail keeps every row and the column keeps its indexes
ALTER TABLE "case_law_index_jobs"
  DROP CONSTRAINT IF EXISTS "case_law_index_jobs_decision_id_case_law_decisions_id_fk";--> statement-breakpoint

-- Why an erasure happened, on its `redact` rows, and on a `remove` row the
-- run that removed the decision row and the erasure it relied on. All three
-- start NULL: erasures recorded before this change carry no reason and are
-- not removable.
ALTER TABLE "case_law_index_jobs"
  ADD COLUMN IF NOT EXISTS "erasure_reason" varchar(32),
  ADD COLUMN IF NOT EXISTS "run_id" uuid,
  ADD COLUMN IF NOT EXISTS "erasure_job_id" uuid;--> statement-breakpoint

-- A sixth operation on the case-law trail only: `remove`. Widening an IN
-- list accepts every value the old list accepted, so the check is re-added
-- NOT VALID, as the `withdraw` widening was; its online validation is
-- already registered by name.
-- stella-migration-safety: reviewed drop-constraint - drops only this check, re-added in the next statement with one more accepted value
ALTER TABLE "case_law_index_jobs"
  DROP CONSTRAINT IF EXISTS "case_law_index_jobs_operation_values";--> statement-breakpoint
ALTER TABLE "case_law_index_jobs"
  ADD CONSTRAINT "case_law_index_jobs_operation_values"
  CHECK ("operation" IN ('index', 'delete', 'redact', 'rebuild', 'withdraw', 'remove')) NOT VALID;--> statement-breakpoint

-- Both checks read only the columns added above, NULL on every stored row
-- and on no stored row `remove`, so their online validation has no data work.
ALTER TABLE "case_law_index_jobs"
  ADD CONSTRAINT "case_law_index_jobs_erasure_reason_values"
  CHECK ("erasure_reason" IS NULL OR ("operation" = 'redact' AND "erasure_reason" IN ('import_rollback', 'personal_data', 'takedown'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "case_law_index_jobs"
  ADD CONSTRAINT "case_law_index_jobs_removal_shape"
  CHECK (("operation" <> 'remove' AND "run_id" IS NULL AND "erasure_job_id" IS NULL) OR ("operation" = 'remove' AND "status" = 'succeeded' AND "decision_id" IS NOT NULL AND "run_id" IS NOT NULL AND "erasure_job_id" IS NOT NULL)) NOT VALID;
