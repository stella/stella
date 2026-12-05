SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- How the latest stored-count refresh that reached a source ended, and since
-- when every such refresh has ended so. Nullable with no default, so adding
-- them rewrites no stored row; the checks are added NOT VALID, and every
-- existing row already satisfies them.
ALTER TABLE "case_law_sources" ADD COLUMN "stored_total_last_outcome" varchar(32);--> statement-breakpoint
ALTER TABLE "case_law_sources" ADD COLUMN "stored_total_last_outcome_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "case_law_sources"
  ADD CONSTRAINT "case_law_sources_stored_total_last_outcome_pair"
  CHECK (("stored_total_last_outcome" IS NULL) = ("stored_total_last_outcome_since" IS NULL)) NOT VALID,
  ADD CONSTRAINT "case_law_sources_stored_total_last_outcome_allowed"
  CHECK ("stored_total_last_outcome" IS NULL OR "stored_total_last_outcome" IN ('refreshed', 'spaced', 'held_gate', 'held_deadline', 'held_claim', 'held_no_budget', 'count_failed', 'unavailable')) NOT VALID;--> statement-breakpoint

-- The ingestion role's UPDATE on this table is column-scoped: the refresh
-- records its outcome through these columns only if they are named here.
GRANT UPDATE (stored_total_last_outcome, stored_total_last_outcome_since)
  ON TABLE "case_law_sources"
  TO stella_ingestion;--> statement-breakpoint

-- A cycle the shared load governor stops at a page boundary is recorded as
-- paused with its own reason. The check is widened in place: the old one was
-- added NOT VALID, and so is this one, which every existing row satisfies.
-- stella-migration-safety: reviewed drop-constraint - the check is re-added in the same statement with one more allowed reason, so no write the running release makes is refused at any moment; a rollback keeps the wider check, which the earlier release's writes still satisfy.
ALTER TABLE "case_law_ingestion_events"
  DROP CONSTRAINT "case_law_ingestion_events_pause_reason_valid",
  ADD CONSTRAINT "case_law_ingestion_events_pause_reason_valid"
  CHECK (
    (status = 'paused' AND pause_reason IS NOT NULL AND pause_reason IN ('decision_allowance_exhausted', 'load_governor_yield'))
    OR (status <> 'paused' AND pause_reason IS NULL)
  ) NOT VALID;
