SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A run that ends on a statement timeout waits longer each time, and a job
-- that keeps timing out parks until a release changes it. The counter is a
-- constant default and the park fields are nullable: added in the catalog
-- without rewriting a row, and every existing job starts runnable.
ALTER TABLE "scheduler_jobs"
  ADD COLUMN IF NOT EXISTS "consecutive_statement_timeouts" smallint DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "parked_reason" text,
  ADD COLUMN IF NOT EXISTS "parked_release" text;--> statement-breakpoint
-- A parked job names its reason and the release that parked it, together.
-- NOT VALID: no stored row is parked yet, and writes are checked from here on.
ALTER TABLE "scheduler_jobs" ADD CONSTRAINT "scheduler_jobs_parking_check" CHECK (
  "consecutive_statement_timeouts" >= 0
  AND ("parked_reason" IS NULL) = ("parked_release" IS NULL)
  AND ("parked_reason" IS NULL OR "parked_reason" IN ('statement-timeout'))
) NOT VALID;
