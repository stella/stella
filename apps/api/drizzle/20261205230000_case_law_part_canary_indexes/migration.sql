SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The two part-presence indexes are built concurrently by the online phase.
-- The writer continues to accept rows throughout the build.
