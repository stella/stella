SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The public listing's decision type index,
-- `case_law_decisions_country_decision_type_date_listed_idx` on
-- (country, lower(decision_type), date key, id), partial on the listing gate,
-- is declared in src/db/schema/case-law.ts and built concurrently after
-- deploy by its online migration entry in src/db/online-migration-entries/;
-- the online phase analyzes the table after building it. This migration
-- records the schema change and introduces that entry.
