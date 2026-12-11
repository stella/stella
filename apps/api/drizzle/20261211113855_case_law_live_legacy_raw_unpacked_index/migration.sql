SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record the release that moves the live legacy raw pointer probe to an index
-- that leaves packed pointers out. The online runner builds
-- case_law_decisions_live_legacy_raw_unpacked_idx with CREATE INDEX
-- CONCURRENTLY (indexes-case-law-decisions-live-legacy-raw-unpacked-idx), then
-- drops case_law_decisions_live_legacy_raw_source_idx with DROP INDEX
-- CONCURRENTLY once the new index is valid
-- (replacements-case-law-decisions-live-legacy-raw-source-idx).
SELECT 1;
