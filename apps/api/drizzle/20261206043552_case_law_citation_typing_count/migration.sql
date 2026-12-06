-- requires: 20261206043551_case_law_us_identifier_completion
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE case_law_decision_identifier_backfills
  ADD COLUMN first_typed_citation_count bigint NOT NULL DEFAULT 0,
  ADD COLUMN last_completed_first_typed_citation_count bigint NOT NULL DEFAULT 0;
