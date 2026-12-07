SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

GRANT SELECT (decision_identifier_backfill_version)
  ON TABLE case_law_sources TO stella_public_law_reader;
