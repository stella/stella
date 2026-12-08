SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE case_law_sources
  ADD COLUMN decision_identifier_backfill_version varchar(32);--> statement-breakpoint

ALTER TABLE case_law_decision_identifier_backfills
  ADD COLUMN citation_cursor_decision_id uuid;--> statement-breakpoint

GRANT UPDATE (decision_identifier_backfill_version)
  ON TABLE case_law_sources
  TO stella_ingestion;
