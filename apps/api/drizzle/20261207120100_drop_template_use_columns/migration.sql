SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '120s';--> statement-breakpoint

-- Template use is counted in library_usage_items and library_usage_events,
-- with a 90-day window, people and weekly buckets; nothing reads or writes the
-- lifetime counter any more.
-- stella-migration-safety: reviewed drop-column - library usage replaced the lifetime counter; the release before this one already stopped reading and writing it.
ALTER TABLE "templates" DROP COLUMN IF EXISTS "use_count";--> statement-breakpoint
-- stella-migration-safety: reviewed drop-column - library usage records each template use with its time; the release before this one already stopped reading and writing it.
ALTER TABLE "templates" DROP COLUMN IF EXISTS "last_used_at";
