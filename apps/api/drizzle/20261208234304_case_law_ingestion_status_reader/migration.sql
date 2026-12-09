-- requires: 20261206000500_case_law_part_hold_waiters
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE POLICY "public_law_reader_access" ON "case_law_reconciliation_items"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "case_law_ingestion_failures"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "case_law_ingestion_failure_evidence"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint
CREATE POLICY "public_law_reader_access" ON "eu_completion_receipts"
  AS PERMISSIVE FOR SELECT TO "stella_public_law_reader" USING (true);--> statement-breakpoint

GRANT SELECT (source_id, slice, revival_count, status, attempts,
  next_attempt_at, first_seen_at, last_attempt_at, listing_observed_at)
  ON TABLE "case_law_reconciliation_items" TO "stella_public_law_reader";--> statement-breakpoint
GRANT SELECT (source_id, created_at)
  ON TABLE "case_law_ingestion_failures" TO "stella_public_law_reader";--> statement-breakpoint
GRANT SELECT (source_id, identity_kind, observed_at, created_at)
  ON TABLE "case_law_ingestion_failure_evidence" TO "stella_public_law_reader";--> statement-breakpoint
GRANT SELECT (source_id, mode, parser_version, status, target, attempts, attempt_state,
  systemic_failures, systemic_progress, refusal_count, refusal_progress, refusal_hold_until,
  mirror_waits, retry_at, written_at, written_parser_version, superseded_at,
  created_at, updated_at, completed_at)
  ON TABLE "eu_completion_receipts" TO "stella_public_law_reader";
