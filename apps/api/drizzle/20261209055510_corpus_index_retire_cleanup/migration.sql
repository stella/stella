-- requires: 20261117203000_corpus_index_generation_retire
SET LOCAL lock_timeout = '240s';--> statement-breakpoint
SET LOCAL statement_timeout = '250s';--> statement-breakpoint
-- Projection writers read the registry row in every statement. Taking the
-- mutation fence first lets running writers finish and queues new ones, so
-- the column and check below get their moment alone with the table.
SELECT "lock_corpus_projection_mutations_exclusive"();--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- When a retired generation's projection history was last found empty: its
-- states, revisions (intents), delete tasks and revision sequence rows. NULL
-- on a retired generation is the cleanup it is still owed, which survives
-- any run that stops (paused, deferred, crashed) until one finishes it.
ALTER TABLE "corpus_index_generations"
  ADD COLUMN "history_cleared_at" timestamptz;--> statement-breakpoint

-- A small registry table (a handful of rows per family), so validating the
-- check reads it in one go.
-- squawk-ignore constraint-missing-not-valid -- the scan reads the generation registry (a handful of rows per family) under the fence taken above
ALTER TABLE "corpus_index_generations" ADD CONSTRAINT "corpus_index_generations_history_cleared_retired" CHECK ("history_cleared_at" IS NULL OR "status" = 'retired');--> statement-breakpoint

-- The bookkeeping a retired generation keeps once its entity pages are gone
-- (purge_retired_corpus_index_generation_page): its delete tasks, then its
-- revision sequence rows, at most `max_rows` of one kind per call, by primary
-- key. A call that finds nothing left records the generation's history as
-- cleared. Entity history left behind is refused: the entity pages come first.
-- stella-migration-safety: reviewed security-definer - trusted search_path, retired-generation check, a 10000-row ceiling and primary-key order bound every call to one page of one retired generation's bookkeeping; PUBLIC execute is revoked below
CREATE FUNCTION public."purge_retired_corpus_index_generation_bookkeeping_page"(
  target_family text,
  target_generation text,
  max_rows integer
)
RETURNS TABLE (
  deleted_delete_task_count integer,
  deleted_revision_count integer,
  cleared boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  task_count integer := 0;
  revision_count integer := 0;
  cleared_at timestamptz;
BEGIN
  IF max_rows IS NULL OR max_rows < 1 OR max_rows > 10000 THEN
    RAISE EXCEPTION 'retired bookkeeping purge page must be between 1 and 10000 rows';
  END IF;

  -- Retired is terminal, so the status needs no row lock to hold. A row lock
  -- here would also deadlock two pages of one generation: the stamp below
  -- takes the exclusive mutation fence before it waits for the row.
  SELECT generation."history_cleared_at"
  INTO cleared_at
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retired bookkeeping purge requires a retired generation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_states" state
    WHERE state."family" = target_family
      AND state."generation" = target_generation
  ) OR EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_intents" intent
    WHERE intent."family" = target_family
      AND intent."generation" = target_generation
  ) THEN
    RAISE EXCEPTION 'retired bookkeeping purge runs after the entity history of %/% is gone', target_family, target_generation;
  END IF;

  DELETE FROM public."corpus_index_projection_delete_tasks" task
  WHERE (task."family", task."generation", task."index_id", task."delete_opstamp") IN (
    SELECT page."family", page."generation", page."index_id", page."delete_opstamp"
    FROM public."corpus_index_projection_delete_tasks" page
    WHERE page."family" = target_family
      AND page."generation" = target_generation
    ORDER BY page."index_id", page."delete_opstamp"
    LIMIT max_rows
  );
  GET DIAGNOSTICS task_count = ROW_COUNT;

  IF task_count = 0 THEN
    DELETE FROM public."corpus_index_projection_revisions" revision
    WHERE (revision."family", revision."generation", revision."revision") IN (
      SELECT page."family", page."generation", page."revision"
      FROM public."corpus_index_projection_revisions" page
      WHERE page."family" = target_family
        AND page."generation" = target_generation
      ORDER BY page."revision"
      LIMIT max_rows
    );
    GET DIAGNOSTICS revision_count = ROW_COUNT;
  END IF;

  IF task_count = 0 AND revision_count = 0 THEN
    -- Any statement on the registry takes the exclusive projection mutation
    -- fence (its lifecycle trigger), so only the first page that finds the
    -- history empty writes the stamp; a page racing it matches no row.
    IF cleared_at IS NULL THEN
      UPDATE public."corpus_index_generations" generation
      SET "history_cleared_at" = pg_catalog.clock_timestamp()
      WHERE generation."family" = target_family
        AND generation."generation" = target_generation
        AND generation."status" = 'retired'
        AND generation."history_cleared_at" IS NULL;
    END IF;
    RETURN QUERY SELECT 0, 0, true;
    RETURN;
  END IF;

  RETURN QUERY SELECT task_count, revision_count, false;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."purge_retired_corpus_index_generation_bookkeeping_page"(text, text, integer)
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."purge_retired_corpus_index_generation_bookkeeping_page"(text, text, integer)
  TO stella_ingestion;
