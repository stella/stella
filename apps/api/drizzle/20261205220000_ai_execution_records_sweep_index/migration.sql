SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The sweep also removes records a newer one replaced, so it reads every
-- record past the window: index the write time for all rows instead of only
-- the records whose subject is gone.
-- stella-migration-safety: reviewed drop-object - the index only served the sweep, which the runner runs; a running API task never reads it, and rollback recreates the partial index from the previous migration.
DROP INDEX "ai_execution_records_unlinked_created_idx";--> statement-breakpoint
CREATE INDEX "ai_execution_records_created_idx" ON "ai_execution_records" ("created_at");
