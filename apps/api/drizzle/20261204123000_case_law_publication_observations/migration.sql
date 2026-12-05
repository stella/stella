SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Empty metadata columns for verified publication-range coverage and item pruning.
ALTER TABLE "case_law_coverage_slices" ADD COLUMN "proof_observed_at" timestamptz;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "listing_observed_at" timestamptz;
