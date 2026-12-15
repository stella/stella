SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Coverage is read through stella_case_law_coverage_summary_v2().
-- stella-migration-safety: reviewed drop-object - the original summary reader has no caller; it only returned the stored summary
DROP FUNCTION public.stella_case_law_coverage_summary();
