SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The sitemap's month index on `content_changed_at`,
-- partial on the typed `published` column, is declared in
-- src/db/schema/case-law.ts and built concurrently after deploy by its online
-- migration entry,
-- src/db/online-migration-entries/indexes-case-law-decisions-sitemap-content-month-idx.ts.
-- This migration records the schema change and introduces that entry.
