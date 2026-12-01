import { type SQL, sql } from "drizzle-orm";

/**
 * The public-law reader's access to the calendar counts, which a migration
 * grants only after a production release declares the columns. Tests that
 * read the counts as the reader before then apply it to their own database;
 * the grant migration states the same statements.
 */
export const CALENDAR_READER_GRANTS = sql`DO $grants$ BEGIN
  CREATE POLICY public_law_reader_access ON public.case_law_calendar_counts FOR SELECT TO stella_public_law_reader
    USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
      AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));
  GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts TO stella_public_law_reader;
  CREATE POLICY public_law_reader_access ON public.case_law_calendar_deltas FOR SELECT TO stella_public_law_reader
    USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
      AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));
  GRANT SELECT (id, country, court, granularity, period, source_id, delta) ON public.case_law_calendar_deltas TO stella_public_law_reader;
  GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts_live TO stella_public_law_reader;
  GRANT EXECUTE ON FUNCTION public.case_law_calendar_fold_within_window() TO stella_public_law_reader;
  GRANT EXECUTE ON FUNCTION public.case_law_calendar_ready(text) TO stella_public_law_reader;
END $grants$`;

export const grantCalendarToReader = async (db: {
  execute: (query: SQL) => Promise<unknown>;
}) => {
  await db.execute(CALENDAR_READER_GRANTS);
};
