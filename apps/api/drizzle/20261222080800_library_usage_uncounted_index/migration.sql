SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index of the library uses an item's all-time count
-- has not taken yet, `library_usage_events_uncounted_idx`, partial on
-- `all_time_counted`, is declared in src/db/schema/library-usage.ts and built
-- concurrently after deploy by its online migration entry,
-- src/db/online-migration-entries/indexes-library-usage-events-uncounted-idx.ts.
-- This migration records the schema change and introduces that entry.
