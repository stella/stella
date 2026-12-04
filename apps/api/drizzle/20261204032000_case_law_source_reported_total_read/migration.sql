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
        AND ("reported_total_unreadable_since" IS NULL OR "reported_total_read_at" IS NOT NULL));--> statement-breakpoint

-- The ingestion role's UPDATE on this table is column-scoped: the total poll
-- records each read through these columns only if they are named here.
GRANT UPDATE (reported_total_read_at, reported_total_unreadable_since, reported_total_error_tag)
  ON TABLE "case_law_sources"
  TO stella_ingestion;--> statement-breakpoint

-- The coverage page and the agent tool state since when a publisher's total
-- cannot be read. The error tag stays operator-only.
GRANT SELECT (reported_total_read_at, reported_total_unreadable_since)
  ON TABLE "case_law_sources"
  TO stella_public_law_reader;
--> statement-breakpoint

-- The unbroken run of identical failed cycles each listed source's latest
-- event ends, for every listed source whose latest event failed, stored no
-- page and carries a message. One definition for the ingestion report and
-- the public coverage read; each source reads its latest event, its latest
-- event outside the run, and the run between them, on the latest-first index
-- on source and finish time. The message only bounds the run; it is not
-- returned.
CREATE FUNCTION public.case_law_source_failure_runs(source_ids uuid[])
RETURNS TABLE (source_id uuid, cycles integer, started_at timestamptz, last_at timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT s.id, run.cycles, run.started_at, latest.finished_at
  FROM public.case_law_sources AS s
  CROSS JOIN LATERAL (
    SELECT e.status, e.pages_processed, e.error_message, e.finished_at
    FROM public.case_law_ingestion_events AS e
    WHERE e.source_id = s.id
    ORDER BY e.finished_at DESC, e.id DESC
    LIMIT 1
  ) AS latest
  LEFT JOIN LATERAL (
    SELECT e.finished_at, e.id
    FROM public.case_law_ingestion_events AS e
    WHERE e.source_id = s.id
      AND NOT (e.status = 'failed'
        AND e.pages_processed = 0
        AND e.error_message IS NOT DISTINCT FROM latest.error_message)
    ORDER BY e.finished_at DESC, e.id DESC
    LIMIT 1
  ) AS last_other ON true
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS cycles, min(e.finished_at) AS started_at
    FROM public.case_law_ingestion_events AS e
    WHERE e.source_id = s.id
      -- The same order as the reads above, so an event that shares its
      -- finish time with the one before the run still falls on its side.
      AND (last_other.id IS NULL
        OR (e.finished_at, e.id) > (last_other.finished_at, last_other.id))
  ) AS run
  WHERE s.id = ANY (source_ids)
    AND latest.status = 'failed'
    AND latest.pages_processed = 0
    AND latest.error_message IS NOT NULL
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_source_failure_runs(uuid[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_source_failure_runs(uuid[]) TO stella;--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - bounded read-only attempt timing for redistributable sources; no event text, counts of pages or source configuration exposed
CREATE FUNCTION public.read_case_law_coverage_source_attempts()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH shown AS (
    SELECT s.id
    FROM public.case_law_sources AS s
    WHERE s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true'
  )
  SELECT jsonb_build_object(
    'lastEventAt', (
      SELECT max(latest.finished_at)
      FROM shown
      CROSS JOIN LATERAL (
        SELECT e.finished_at
        FROM public.case_law_ingestion_events AS e
        WHERE e.source_id = shown.id
        ORDER BY e.finished_at DESC, e.id DESC
        LIMIT 1
      ) AS latest
    ),
    'failureRuns', coalesce((
      SELECT jsonb_object_agg(run.source_id::text, jsonb_build_object(
        'cycles', run.cycles,
        'startedAt', run.started_at,
        'lastAt', run.last_at
      ))
      FROM public.case_law_source_failure_runs(ARRAY(SELECT id FROM shown)) AS run
    ), '{}'::jsonb)
  )
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.read_case_law_coverage_source_attempts() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.read_case_law_coverage_source_attempts() TO stella_public_law_reader;
