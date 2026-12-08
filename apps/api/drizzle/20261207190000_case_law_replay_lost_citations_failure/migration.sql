SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Admit the lost-citations failure class: a replayed row whose write would
-- drop a reference its stored citations hold, recorded as the row's own
-- failure. The check is replaced under the same name, so a release that
-- validates it still finds it; the replacement lists every earlier class, so
-- no row the old check admitted is refused, and the online constraint
-- validation scans the table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the failure class check replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "case_law_replay_batches"
  DROP CONSTRAINT "case_law_replay_batches_failure_code_check";--> statement-breakpoint

ALTER TABLE "case_law_replay_batches"
  ADD CONSTRAINT "case_law_replay_batches_failure_code_check"
    CHECK ("failure_code" IS NULL OR "failure_code" IN ('stored-raw-timeout', 'stored-raw-too-large', 'stored-raw-read', 'adapter-exception', 'lost-citations', 'writer-retryable', 'receipt-write', 'tick-deadline', 'tick-cancelled', 'unexpected')) NOT VALID;
