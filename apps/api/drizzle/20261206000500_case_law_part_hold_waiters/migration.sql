SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE "case_law_reconciliation_items" ADD COLUMN "waiting_on_part_hold" text;

-- The historical-tier canary index builds concurrently in the online phase.
