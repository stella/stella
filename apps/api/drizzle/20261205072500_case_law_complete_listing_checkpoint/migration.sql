-- requires: 20261117150000_case_law_source_import_snapshot
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE "case_law_sources"
  ADD COLUMN "last_complete_listing_at" timestamp with time zone;
--> statement-breakpoint

GRANT SELECT ("last_complete_listing_at"), UPDATE ("last_complete_listing_at")
  ON TABLE "case_law_sources"
  TO stella_ingestion;
