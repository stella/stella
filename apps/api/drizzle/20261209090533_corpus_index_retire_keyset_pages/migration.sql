-- requires: 20261209055510_corpus_index_retire_cleanup
SET LOCAL lock_timeout = '240s';--> statement-breakpoint
SET LOCAL statement_timeout = '250s';--> statement-breakpoint
-- Projection writers read the registry row in every statement. Taking the
-- mutation fence first lets running writers finish and queues new ones, so
-- the column and checks below get their moment alone with the table.
SELECT "lock_corpus_projection_mutations_exclusive"();--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- When a retired generation's states and revisions (intents) were last found
-- gone after the entity pages' keyset; the bookkeeping pages wait for it.
ALTER TABLE "corpus_index_generations"
  ADD COLUMN "entity_history_cleared_at" timestamptz;--> statement-breakpoint

-- A generation whose whole history was recorded cleared had its entities
-- cleared first.
UPDATE "corpus_index_generations"
SET "entity_history_cleared_at" = "history_cleared_at"
WHERE "history_cleared_at" IS NOT NULL;--> statement-breakpoint

-- A small registry table (a handful of rows per family), so validating the
-- checks reads it in one go.
-- squawk-ignore constraint-missing-not-valid -- the scan reads the generation registry (a handful of rows per family) under the fence taken above
ALTER TABLE "corpus_index_generations" ADD CONSTRAINT "corpus_index_generations_entity_history_cleared_retired" CHECK ("entity_history_cleared_at" IS NULL OR "status" = 'retired');--> statement-breakpoint
-- squawk-ignore constraint-missing-not-valid -- the scan reads the generation registry (a handful of rows per family) under the fence taken above
ALTER TABLE "corpus_index_generations" ADD CONSTRAINT "corpus_index_generations_history_cleared_after_entities" CHECK ("history_cleared_at" IS NULL OR "entity_history_cleared_at" IS NOT NULL);--> statement-breakpoint

-- The page functions chose their own rows: a page bounded in entities let one
-- entity with a long revision history outgrow every page. The pages now read
-- their rows by keyset in the API (each read is in the query-plan registry)
-- and these functions delete exactly the keys they are given.
-- stella-migration-safety: reviewed drop-object - the retire command is the only caller and moves to the functions below in this release
DROP FUNCTION IF EXISTS public."purge_retired_corpus_index_generation_page"(text, text, uuid, integer);--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - the retire command is the only caller and moves to the functions below in this release
DROP FUNCTION IF EXISTS public."purge_retired_corpus_index_generation_bookkeeping_page"(text, text, integer);--> statement-breakpoint

-- One page of a retired generation's entity history: the given states (by
-- entity) and revisions (by id), states first, since a state names its
-- applied revision. At most 10000 keys of each kind.
-- stella-migration-safety: reviewed security-definer - trusted search_path, retired-generation check, a 10000-key ceiling and key equality bound every call to rows of one retired generation; PUBLIC execute is revoked below
CREATE FUNCTION public."purge_retired_corpus_index_generation_entities"(
  target_family text,
  target_generation text,
  state_entities uuid[],
  intent_ids uuid[]
)
RETURNS TABLE (
  deleted_state_count integer,
  deleted_intent_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  state_count integer;
  intent_count integer;
BEGIN
  IF state_entities IS NULL OR intent_ids IS NULL
     OR pg_catalog.cardinality(state_entities) > 10000
     OR pg_catalog.cardinality(intent_ids) > 10000 THEN
    RAISE EXCEPTION 'retired history page takes at most 10000 states and 10000 revisions';
  END IF;
  -- Retired is terminal, so the status needs no row lock to hold.
  PERFORM 1
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retired history purge requires a retired generation';
  END IF;

  DELETE FROM public."corpus_index_projection_states" state
  WHERE state."family" = target_family
    AND state."generation" = target_generation
    AND state."entity_id" = ANY(state_entities);
  GET DIAGNOSTICS state_count = ROW_COUNT;

  DELETE FROM public."corpus_index_projection_intents" intent
  WHERE intent."id" = ANY(intent_ids)
    AND intent."family" = target_family
    AND intent."generation" = target_generation;
  GET DIAGNOSTICS intent_count = ROW_COUNT;

  RETURN QUERY SELECT state_count, intent_count;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."purge_retired_corpus_index_generation_entities"(text, text, uuid[], uuid[])
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."purge_retired_corpus_index_generation_entities"(text, text, uuid[], uuid[])
  TO stella_ingestion;--> statement-breakpoint

-- Records the entity history cleared once nothing is left after the entity
-- pages' keyset: states after `after_state`, revisions at or after
-- (`after_intent_entity`, `after_intent_created_at`), each read from its
-- keyset onward. Every row before the keyset is gone: the pages delete in
-- keyset order, a revision keyset names the last revision a page deleted
-- (rows at that key a page left are still there to read), and the database
-- refuses new writes to a retired generation. False while anything is left.
-- stella-migration-safety: reviewed security-definer - trusted search_path, retired-generation check, two keyset-bounded existence reads, and one registry stamp of the target generation; PUBLIC execute is revoked below
CREATE FUNCTION public."finish_retired_corpus_index_generation_entities"(
  target_family text,
  target_generation text,
  after_state uuid,
  after_intent_entity uuid,
  after_intent_created_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lowest constant uuid := '00000000-0000-0000-0000-000000000000';
  cleared_at timestamptz;
BEGIN
  -- Retired is terminal, so the status needs no row lock to hold. A row lock
  -- here would also deadlock two calls for one generation: the stamp below
  -- takes the exclusive mutation fence before it waits for the row.
  SELECT generation."entity_history_cleared_at"
  INTO cleared_at
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retired history purge requires a retired generation';
  END IF;
  IF cleared_at IS NOT NULL THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_states" state
    WHERE state."family" = target_family
      AND state."generation" = target_generation
      AND state."entity_id" >= coalesce(after_state, lowest)
      AND (after_state IS NULL OR state."entity_id" <> after_state)
  ) OR EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_intents" intent
    WHERE intent."family" = target_family
      AND intent."generation" = target_generation
      AND (intent."entity_id", intent."created_at") >= (
        coalesce(after_intent_entity, lowest),
        coalesce(after_intent_created_at, '-infinity'::timestamptz)
      )
  ) THEN
    RETURN false;
  END IF;

  -- Any statement on the registry takes the exclusive projection mutation
  -- fence (its lifecycle trigger), so a racing page matches no row.
  UPDATE public."corpus_index_generations" generation
  SET "entity_history_cleared_at" = pg_catalog.clock_timestamp()
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired'
    AND generation."entity_history_cleared_at" IS NULL;
  RETURN true;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."finish_retired_corpus_index_generation_entities"(text, text, uuid, uuid, timestamptz)
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."finish_retired_corpus_index_generation_entities"(text, text, uuid, uuid, timestamptz)
  TO stella_ingestion;--> statement-breakpoint

-- One page of a retired generation's bookkeeping once its entity history is
-- recorded cleared: the given delete tasks (by primary key) and revision log
-- rows (by revision). At most 10000 keys of each kind.
-- stella-migration-safety: reviewed security-definer - trusted search_path, retired-generation and cleared-entities checks, a 10000-key ceiling and primary-key equality bound every call to rows of one retired generation; PUBLIC execute is revoked below
CREATE FUNCTION public."purge_retired_corpus_index_generation_bookkeeping"(
  target_family text,
  target_generation text,
  task_index_ids text[],
  task_opstamps bigint[],
  revisions bigint[]
)
RETURNS TABLE (
  deleted_delete_task_count integer,
  deleted_revision_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  task_count integer;
  revision_count integer;
BEGIN
  IF task_index_ids IS NULL OR task_opstamps IS NULL OR revisions IS NULL
     OR pg_catalog.cardinality(task_index_ids) <> pg_catalog.cardinality(task_opstamps)
     OR pg_catalog.cardinality(task_index_ids) > 10000
     OR pg_catalog.cardinality(revisions) > 10000 THEN
    RAISE EXCEPTION 'retired bookkeeping page takes at most 10000 delete tasks and 10000 revision log rows';
  END IF;
  PERFORM 1
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired'
    AND generation."entity_history_cleared_at" IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retired bookkeeping purge runs after the entity history of %/% is recorded cleared', target_family, target_generation;
  END IF;

  DELETE FROM public."corpus_index_projection_delete_tasks" task
  USING ROWS FROM (
    pg_catalog.unnest(task_index_ids),
    pg_catalog.unnest(task_opstamps)
  ) AS page("index_id", "delete_opstamp")
  WHERE task."family" = target_family
    AND task."generation" = target_generation
    AND task."index_id" = page."index_id"
    AND task."delete_opstamp" = page."delete_opstamp";
  GET DIAGNOSTICS task_count = ROW_COUNT;

  DELETE FROM public."corpus_index_projection_revisions" revision
  WHERE revision."family" = target_family
    AND revision."generation" = target_generation
    AND revision."revision" = ANY(revisions);
  GET DIAGNOSTICS revision_count = ROW_COUNT;

  RETURN QUERY SELECT task_count, revision_count;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."purge_retired_corpus_index_generation_bookkeeping"(text, text, text[], bigint[], bigint[])
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."purge_retired_corpus_index_generation_bookkeeping"(text, text, text[], bigint[], bigint[])
  TO stella_ingestion;--> statement-breakpoint

-- Records the whole history cleared once the entities are and nothing is left
-- after the bookkeeping pages' keyset: delete tasks after
-- (`after_task_index_id`, `after_task_opstamp`) and revision log rows after
-- `after_revision`. False while anything is left.
-- stella-migration-safety: reviewed security-definer - trusted search_path, retired-generation and cleared-entities checks, two keyset-bounded existence reads, and one registry stamp of the target generation; PUBLIC execute is revoked below
CREATE FUNCTION public."finish_retired_corpus_index_generation_history"(
  target_family text,
  target_generation text,
  after_task_index_id text,
  after_task_opstamp bigint,
  after_revision bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cleared_at timestamptz;
BEGIN
  SELECT generation."history_cleared_at"
  INTO cleared_at
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired'
    AND generation."entity_history_cleared_at" IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retired bookkeeping purge runs after the entity history of %/% is recorded cleared', target_family, target_generation;
  END IF;
  IF cleared_at IS NOT NULL THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_delete_tasks" task
    WHERE task."family" = target_family
      AND task."generation" = target_generation
      AND (task."index_id", task."delete_opstamp") > (
        coalesce(after_task_index_id, ''),
        coalesce(after_task_opstamp, -9223372036854775808)
      )
  ) OR EXISTS (
    SELECT 1
    FROM public."corpus_index_projection_revisions" revision
    WHERE revision."family" = target_family
      AND revision."generation" = target_generation
      AND revision."revision" > coalesce(after_revision, -9223372036854775808)
  ) THEN
    RETURN false;
  END IF;

  UPDATE public."corpus_index_generations" generation
  SET "history_cleared_at" = pg_catalog.clock_timestamp()
  WHERE generation."family" = target_family
    AND generation."generation" = target_generation
    AND generation."status" = 'retired'
    AND generation."history_cleared_at" IS NULL;
  RETURN true;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."finish_retired_corpus_index_generation_history"(text, text, text, bigint, bigint)
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."finish_retired_corpus_index_generation_history"(text, text, text, bigint, bigint)
  TO stella_ingestion;
