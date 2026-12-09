import { sql } from "drizzle-orm";

type Database = { execute: (query: unknown) => Promise<unknown> };

// The sampled hit: a helper gave the public-law reader the calendar counts
// before any migration did. A migration now grants exactly this, so the
// census holds it and the same statements are accepted.
// expect-clean: no-unmigrated-test-grant/no-unmigrated-test-grant
const CALENDAR_READER_GRANTS = sql`DO $grants$ BEGIN
  CREATE POLICY public_law_reader_access ON public.case_law_calendar_counts FOR SELECT TO stella_public_law_reader
    USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id));
  GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts TO stella_public_law_reader;
END $grants$`;

// The same helper reaching past the migration: a write the census lacks.
// oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- fixture: a policy and column grant no migration ran must be reported
const CALENDAR_READER_WRITES = sql`DO $grants$ BEGIN
  CREATE POLICY public_law_reader_writes ON public.case_law_calendar_counts FOR INSERT TO stella_public_law_reader
    WITH CHECK (true);
  GRANT INSERT (total) ON public.case_law_calendar_counts TO stella_public_law_reader;
END $grants$`;

// Lint input only: never called, so loading the file runs no SQL.
export const applyFixtureGrants = async (db: Database, relation: string) => {
  await db.execute(CALENDAR_READER_GRANTS);
  await db.execute(CALENDAR_READER_WRITES);

  // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- fixture: a relation named at run time cannot be checked
  await db.execute(sql`GRANT SELECT ON ${sql.identifier(relation)} TO stella`);

  // oxlint-disable-next-line no-unmigrated-test-grant/no-unmigrated-test-grant -- fixture: every table in a schema is never migrated
  await db.execute(sql`GRANT SELECT ON ALL TABLES IN SCHEMA public TO stella`);

  // expect-clean: no-unmigrated-test-grant/no-unmigrated-test-grant
  await db.execute(sql`GRANT SELECT ON case_law_citation_doctrine_reviews TO stella_ingestion`);

  // expect-clean: no-unmigrated-test-grant/no-unmigrated-test-grant
  await db.execute(sql`CREATE TABLE fixture_rows (id integer); GRANT SELECT ON fixture_rows TO stella`);
};

// expect-clean: no-unmigrated-test-grant/no-unmigrated-test-grant
export const parserCase = "GRANT SELECT ON TABLE case_law_decisions TO stella_public_law_reader";
