SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The index of the rows absorbed into each decision,
-- `case_law_decisions_absorbed_into_idx` on (the absorbed-into decision id
-- from the row's metadata, id), partial on rows that carry one, is declared
-- in src/db/schema/case-law.ts and built concurrently after deploy by its
-- online migration entry in src/db/online-migration-entries/; the online
-- phase analyzes the table after building it. This migration records the
-- schema change and introduces that entry.
