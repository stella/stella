SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint

-- The Czech constitutional-court source named its yearly slices
-- "decision-year:<year>" for a short time, and later "<year>". No walk reads
-- or writes the first form. A database holds some, all or none of the eight.
-- stella-migration-safety: reviewed delete-data - coverage bookkeeping under names no code reads or writes, at most eight rows by exact name; rollback needs no restore
DO $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM "case_law_coverage_slices"
  WHERE "source_id" IN (
      SELECT "id" FROM "case_law_sources" WHERE "adapter_key" = 'cz-us'
    )
    AND "slice" IN (
      'decision-year:1993',
      'decision-year:1994',
      'decision-year:1995',
      'decision-year:1996',
      'decision-year:1997',
      'decision-year:1998',
      'decision-year:1999',
      'decision-year:2000'
    );
  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 8 THEN
    RAISE EXCEPTION 'expected at most 8 retired coverage slices, found %', removed;
  END IF;
END
$$;
