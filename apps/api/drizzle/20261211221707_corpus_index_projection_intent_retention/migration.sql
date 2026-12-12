-- requires: 20261117203000_corpus_index_generation_retire
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A cancelled projection revision is terminal: it never left reserved, no
-- state names it as applied, no index entry came from it, and every reader
-- of the projection skips it. Its row may go in any generation. Every other
-- row keeps the guard as 20261117203000 left it.
CREATE OR REPLACE FUNCTION public."guard_corpus_index_projection_history_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  generation_status text;
  rebuild_fenced boolean;
BEGIN
  -- Nested: the states table shares this guard and has no status column.
  IF TG_TABLE_NAME = 'corpus_index_projection_intents' THEN
    IF OLD."status" = 'cancelled' THEN
      RETURN OLD;
    END IF;
  END IF;

  SELECT generation."status"
  INTO generation_status
  FROM public."corpus_index_generations" generation
  WHERE generation."family" = OLD."family"
    AND generation."generation" = OLD."generation";

  IF generation_status = 'retired' THEN
    RETURN OLD;
  END IF;

  IF generation_status IS DISTINCT FROM 'retiring' THEN
    RAISE EXCEPTION 'corpus index projection history requires a retiring or retired generation';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_locks held
    WHERE held."locktype" = 'advisory'
      AND held."pid" = pg_catalog.pg_backend_pid()
      AND held."classid" = 1937007986::oid
      AND held."objid" = 1::oid
      AND held."objsubid" = 2
      AND held."mode" = 'ExclusiveLock'
      AND held."granted"
  ) INTO rebuild_fenced;
  IF NOT rebuild_fenced THEN
    RAISE EXCEPTION 'retiring corpus index projection history requires the rebuild fence';
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint

-- Deleting cancelled revisions changes nothing a projection reader sees (the
-- cancel already moved the revision), so it records no new revision and a
-- flip's census stays current. Any other deleted intent or state still does.
CREATE OR REPLACE FUNCTION "bump_corpus_projection_revision_from_old"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- Nested: the states table shares this function and has no status column.
  IF TG_TABLE_NAME = 'corpus_index_projection_intents' THEN
    INSERT INTO public."corpus_index_projection_revisions"
      ("family", "generation", "transaction_id")
    SELECT DISTINCT
      changed."family",
      changed."generation",
      pg_catalog.pg_current_xact_id()::text::bigint
    FROM old_rows changed
    WHERE changed."status" IS DISTINCT FROM 'cancelled'
    ON CONFLICT DO NOTHING;
    RETURN NULL;
  END IF;
  INSERT INTO public."corpus_index_projection_revisions"
    ("family", "generation", "transaction_id")
  SELECT DISTINCT
    changed."family",
    changed."generation",
    pg_catalog.pg_current_xact_id()::text::bigint
  FROM old_rows changed
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;--> statement-breakpoint

-- One page of the cancelled-revision retention walk: the heap pages
-- [from_page, from_page + page_count) of the intents table, read by TID
-- range (no index), deleting the cancelled revisions cancelled more than 24
-- hours ago on the database clock. Returns what it deleted and the heap's
-- size in pages, so the walk knows where it ends.
-- stella-migration-safety: reviewed security-definer - trusted search_path, a 4096-page ceiling, a fixed status and a database-clock watermark bound every call to cancelled revisions older than a day; PUBLIC execute is revoked below
CREATE FUNCTION public."prune_cancelled_corpus_index_projection_intents"(
  from_page bigint,
  page_count integer
)
RETURNS TABLE (
  deleted_count integer,
  relation_pages bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  removed integer;
  watermark constant timestamptz := pg_catalog.clock_timestamp() - interval '24 hours';
BEGIN
  IF from_page IS NULL OR from_page < 0
     OR page_count IS NULL OR page_count < 1 OR page_count > 4096 THEN
    RAISE EXCEPTION 'cancelled revision retention takes 1 to 4096 heap pages from a non-negative page';
  END IF;

  DELETE FROM public."corpus_index_projection_intents" intent
  WHERE intent.ctid >= pg_catalog.format('(%s,0)', from_page)::tid
    AND intent.ctid < pg_catalog.format('(%s,0)', from_page + page_count)::tid
    AND intent."status" = 'cancelled'
    AND intent."cancelled_at" < watermark;
  GET DIAGNOSTICS removed = ROW_COUNT;

  RETURN QUERY SELECT
    removed,
    pg_catalog.pg_relation_size('public.corpus_index_projection_intents'::regclass)
      / pg_catalog.current_setting('block_size')::bigint;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."prune_cancelled_corpus_index_projection_intents"(bigint, integer)
  FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public."prune_cancelled_corpus_index_projection_intents"(bigint, integer)
  TO stella_ingestion;
