SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Narrow a source's stored-count refresh outcome to the values a refresh
-- writes. The check is replaced under the same name, so a release that
-- validates it still finds it; no stored row carries the dropped value, and
-- the online constraint validation scans the table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the stored-total outcome check replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "case_law_sources"
  DROP CONSTRAINT "case_law_sources_stored_total_last_outcome_allowed";--> statement-breakpoint

ALTER TABLE "case_law_sources"
  ADD CONSTRAINT "case_law_sources_stored_total_last_outcome_allowed"
    CHECK ("stored_total_last_outcome" IS NULL OR "stored_total_last_outcome" IN ('refreshed', 'spaced', 'held_gate', 'held_deadline', 'held_claim', 'count_failed', 'unavailable')) NOT VALID;
