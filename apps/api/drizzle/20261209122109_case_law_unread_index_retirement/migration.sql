SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record the release that retires five case-law indexes no reader uses. The
-- online runner drops each with DROP INDEX CONCURRENTLY
-- (replacements-case-law-unread-indexes).
SELECT 1;
