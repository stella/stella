SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Record the release that retires case_law_provision_citations_eli_idx. The
-- online runner drops it with DROP INDEX CONCURRENTLY
-- (replacements-case-law-provision-citations-eli-idx).
SELECT 1;
