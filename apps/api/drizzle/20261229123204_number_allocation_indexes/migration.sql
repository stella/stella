SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- No SQL change here. The two indexes of a series' given numbers,
-- `number_series_allocations_series_number_uidx` and
-- `number_series_allocations_org_number_idx`, are declared in
-- src/db/schema/billing.ts and built concurrently after deploy by their online
-- migration entry,
-- src/db/online-migration-entries/indexes-number-series-allocations-number.ts.
-- This migration records the schema change and introduces that entry.
