SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Counts the US decisions the windowed citation walk has finished in the
-- current pass. The table holds one row per backfill version, so the check
-- validates within the timeouts above.
ALTER TABLE "case_law_decision_identifier_backfills"
  ADD COLUMN IF NOT EXISTS "citation_decisions_scanned" bigint DEFAULT 0 NOT NULL,
  -- squawk-ignore constraint-missing-not-valid
  ADD CONSTRAINT "case_law_identifier_citation_decisions_nonnegative"
  CHECK ("citation_decisions_scanned" >= 0);
