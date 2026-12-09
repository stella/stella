-- requires: 20261201195600_case_law_calendar_counts
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The public-law reader reads the calendar counts of redistributable sources,
-- as it reads the population counts, and asks whether a country's counts are
-- ready. The readiness verdict runs as its owner, so the reader needs no
-- access to the seed state.
CREATE POLICY public_law_reader_access ON public.case_law_calendar_counts FOR SELECT TO stella_public_law_reader
  USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
    AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));--> statement-breakpoint
GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts TO stella_public_law_reader;--> statement-breakpoint
CREATE POLICY public_law_reader_access ON public.case_law_calendar_deltas FOR SELECT TO stella_public_law_reader
  USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
    AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));--> statement-breakpoint
GRANT SELECT (id, country, court, granularity, period, source_id, delta) ON public.case_law_calendar_deltas TO stella_public_law_reader;--> statement-breakpoint
GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts_live TO stella_public_law_reader;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_calendar_fold_within_window() TO stella_public_law_reader;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_calendar_ready(text) TO stella_public_law_reader;
