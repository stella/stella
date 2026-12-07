SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The publisher total's latest read, kept apart from the total: a failed
-- read leaves the last good total standing and records since when the
-- publisher's count cannot be read. Nullable with no default, so adding them
-- rewrites no stored row.
ALTER TABLE "case_law_sources" ADD COLUMN "reported_total_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "case_law_sources" ADD COLUMN "reported_total_unreadable_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "case_law_sources" ADD COLUMN "reported_total_error_tag" varchar(64);--> statement-breakpoint
ALTER TABLE "case_law_sources" ADD CONSTRAINT "case_law_sources_reported_total_unreadable_pair" CHECK (("reported_total_unreadable_since" IS NULL) = ("reported_total_error_tag" IS NULL)
        AND ("reported_total_unreadable_since" IS NULL OR "reported_total_read_at" IS NOT NULL)) NOT VALID;--> statement-breakpoint

-- The ingestion role's UPDATE on this table is column-scoped: the total poll
-- records each read through these columns only if they are named here.
GRANT UPDATE (reported_total_read_at, reported_total_unreadable_since, reported_total_error_tag)
  ON TABLE "case_law_sources"
  TO stella_ingestion;--> statement-breakpoint


-- The run of attempts that did not complete which each listed source's latest
-- attempt ends, for every listed source whose latest attempt failed or timed
-- out; one definition for the ingestion report and the public coverage read.
-- - A paused cycle is no attempt here: our own brake or lease stopped it, not
--   the publisher, so it neither extends a run nor ends one. Every read below
--   skips it.
-- - The failing run counts attempts by status alone, failed and timed out
--   alike: a page stored before the failure or the deadline, or an error text
--   that varies, does not end it. Only a completed attempt does. It starts
--   after the source's latest completed attempt, an indexed first row, so its
--   start is exact however long it is; `failed_cycles` is counted up to 1000,
--   which every threshold read from it is far below.
-- - The park run is the identical failures that stored no page at the run's
--   end, the evidence for asking the publisher once a day; it is read within
--   the failing run's latest 1000 attempts, a timeout ends it, and it is
--   empty when the latest attempt timed out, stored a page or carries no
--   message.
-- Every boundary is compared as (finished_at, id), the order the reads use.
CREATE FUNCTION public.case_law_source_failure_runs(source_ids uuid[])
RETURNS TABLE (
  source_id uuid,
  failed_cycles integer,
  failing_since timestamptz,
  park_cycles integer,
  park_started_at timestamptz,
  last_at timestamptz
)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT s.id, failing.cycles, first_failed.finished_at,
    park.cycles, park.started_at, latest.finished_at
  FROM public.case_law_sources AS s
  CROSS JOIN LATERAL (
    SELECT e.status, e.pages_processed, e.error_message, e.finished_at
    FROM public.case_law_ingestion_events AS e
    WHERE e.source_id = s.id AND e.status <> 'paused'
      AND e.finished_at <= CURRENT_TIMESTAMP
    ORDER BY e.finished_at DESC, e.id DESC
    LIMIT 1
  ) AS latest
  CROSS JOIN LATERAL (
    SELECT
      coalesce(max(e.finished_at), '-infinity'::timestamptz) AS finished_at,
      coalesce(
        (array_agg(e.id))[1],
        '00000000-0000-0000-0000-000000000000'::uuid
      ) AS id
    FROM (
      SELECT e.finished_at, e.id
      FROM public.case_law_ingestion_events AS e
      WHERE e.source_id = s.id AND e.status = 'completed'
        AND e.finished_at <= CURRENT_TIMESTAMP
      ORDER BY e.finished_at DESC, e.id DESC
      LIMIT 1
    ) AS e
  ) AS last_completed
  CROSS JOIN LATERAL (
    SELECT e.finished_at
    FROM public.case_law_ingestion_events AS e
    WHERE e.source_id = s.id
      AND e.status <> 'paused'
      AND e.finished_at <= latest.finished_at
      AND (e.finished_at, e.id) > (last_completed.finished_at, last_completed.id)
    ORDER BY e.finished_at ASC, e.id ASC
    LIMIT 1
  ) AS first_failed
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS cycles
    FROM (
      SELECT 1
      FROM public.case_law_ingestion_events AS e
      WHERE e.source_id = s.id
        AND e.status <> 'paused'
        AND e.finished_at <= latest.finished_at
        AND (e.finished_at, e.id) > (last_completed.finished_at, last_completed.id)
      ORDER BY e.finished_at DESC, e.id DESC
      LIMIT 1000
    ) AS counted
  ) AS failing
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS cycles, min(run.finished_at) AS started_at
    FROM (
      SELECT
        e.finished_at,
        bool_and(e.status = 'failed'
          AND e.pages_processed = 0
          AND e.error_message IS NOT DISTINCT FROM latest.error_message)
          OVER (ORDER BY e.finished_at DESC, e.id DESC) AS unbroken
      FROM (
        SELECT e.finished_at, e.id, e.status, e.pages_processed, e.error_message
        FROM public.case_law_ingestion_events AS e
        WHERE e.source_id = s.id
          AND e.status <> 'paused'
          AND e.finished_at <= latest.finished_at
          AND (e.finished_at, e.id) > (last_completed.finished_at, last_completed.id)
        ORDER BY e.finished_at DESC, e.id DESC
        LIMIT 1000
      ) AS e
    ) AS run
    WHERE run.unbroken
      AND latest.status = 'failed'
      AND latest.pages_processed = 0
      AND latest.error_message IS NOT NULL
  ) AS park
  WHERE s.id = ANY (source_ids)
    AND latest.status IN ('failed', 'timeout')
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_source_failure_runs(uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_source_failure_runs(uuid[]) TO stella;--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - bounded read-only attempt timing for redistributable sources, and each source's publisher-total read times the public reader is declared to read; no event text, error tags, counts of pages or source configuration exposed
CREATE FUNCTION public.read_case_law_coverage_source_attempts()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH shown AS (
    SELECT s.id
    FROM public.case_law_sources AS s
    WHERE s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true'
  ),
  latest AS (
    SELECT shown.id, last.finished_at
    FROM shown
    CROSS JOIN LATERAL (
      SELECT e.finished_at
      FROM public.case_law_ingestion_events AS e
      WHERE e.source_id = shown.id
        AND e.finished_at <= CURRENT_TIMESTAMP
      ORDER BY e.finished_at DESC, e.id DESC
      LIMIT 1
    ) AS last
  )
  SELECT jsonb_build_object(
    'lastAttempts', coalesce((
      SELECT jsonb_object_agg(latest.id::text, latest.finished_at)
      FROM latest
    ), '{}'::jsonb),
    'failureRuns', coalesce((
      SELECT jsonb_object_agg(run.source_id::text, jsonb_build_object(
        'failedCycles', run.failed_cycles,
        'failingSince', run.failing_since,
        'parkCycles', run.park_cycles,
        'parkStartedAt', run.park_started_at,
        'lastAt', run.last_at
      ))
      FROM public.case_law_source_failure_runs(ARRAY(SELECT id FROM shown)) AS run
    ), '{}'::jsonb),
    -- Staged: the two reported-total read columns of every source row, as
    -- the public reader will read them once a later release grants them;
    -- the page then reads them directly and they leave this function.
    'publisherReads', coalesce((
      SELECT jsonb_object_agg(s.id::text, jsonb_build_object(
        'readAt', s.reported_total_read_at,
        'unreadableSince', s.reported_total_unreadable_since
      ))
      FROM public.case_law_sources AS s
      JOIN shown ON shown.id = s.id
      WHERE s.reported_total_read_at IS NOT NULL
        OR s.reported_total_unreadable_since IS NOT NULL
    ), '{}'::jsonb)
  )
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.read_case_law_coverage_source_attempts() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.read_case_law_coverage_source_attempts() TO stella_public_law_reader;
