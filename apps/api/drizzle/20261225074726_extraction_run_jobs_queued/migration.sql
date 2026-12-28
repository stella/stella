SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "extraction_runs" ADD COLUMN "jobs_queued_at" timestamp with time zone;
