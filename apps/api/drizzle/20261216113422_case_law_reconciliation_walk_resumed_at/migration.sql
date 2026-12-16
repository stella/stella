SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_walks" ADD COLUMN "resumed_at" timestamp with time zone;
