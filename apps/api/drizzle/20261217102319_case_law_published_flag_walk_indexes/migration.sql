SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. Five indexes on `case_law_decisions`, each partial on
-- the typed `published` column, are declared in src/db/schema/case-law.ts and
-- built concurrently after deploy by their online migration entry,
-- src/db/online-migration-entries/indexes-case-law-decisions-published-flag-walk-idx.ts;
-- the online phase analyzes the table after building them. This migration
-- records the schema change and introduces that entry.
--
-- It also records the release that retires the filing-date coverage index,
-- which no reader uses. The online runner drops it with DROP INDEX
-- CONCURRENTLY (replacements-case-law-filing-date-coverage-index).
