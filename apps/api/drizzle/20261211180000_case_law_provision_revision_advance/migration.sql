SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The seed walk only creates missing state and runs once; a revision advance
-- changes nothing it writes, so the clock waits for its completion alone.
-- stella-migration-safety: reviewed security-definer - same signature, owner, privileges and pinned search path; only the seed-walk condition changes and it writes nothing
CREATE OR REPLACE FUNCTION public.read_case_law_provision_pending(requested_country text, requested_language text, empty_content_hashes text[])
 RETURNS TABLE(availability text, pending_count text, oldest_pending_at timestamp with time zone, sampled_at timestamp with time zone, revision integer, scope_generation bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  active_scope record;
  requested_revision integer;
BEGIN
  SELECT scope.status, scope.generation INTO active_scope
  FROM public.case_law_provision_extraction_scopes scope
  WHERE scope.country = requested_country AND scope.language = requested_language;
  IF NOT FOUND OR active_scope.status <> 'active' THEN
    RETURN QUERY SELECT 'scope_inactive'::text, NULL::text, NULL::timestamptz,
      now(), NULL::integer, NULL::bigint;
    RETURN;
  END IF;
  SELECT revisions.desired_revision INTO requested_revision
  FROM public.case_law_provision_extraction_revisions revisions
  WHERE revisions.jurisdiction = requested_country;
  IF requested_revision IS NULL THEN
    RETURN QUERY SELECT 'revision_unavailable'::text, NULL::text, NULL::timestamptz,
      now(), NULL::integer, active_scope.generation;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.case_law_provision_repair_cursors
      WHERE name = 'state-seed' AND completed_at IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM public.case_law_provision_repair_cursors
      WHERE name = 'scope-bootstrap' AND completed_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.case_law_provision_scope_transitions
      WHERE country = requested_country AND language = requested_language
        AND generation = active_scope.generation AND completed_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.case_law_provision_extractions
      WHERE jurisdiction = requested_country AND due_at IS NOT NULL AND pending_since IS NULL)
  THEN
    RETURN QUERY SELECT 'state_not_seeded'::text, NULL::text, NULL::timestamptz,
      now(), requested_revision, active_scope.generation;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'available'::text, count(*)::text, min(state.pending_since),
    now(), requested_revision, active_scope.generation
  FROM public.case_law_provision_extractions state
  JOIN public.case_law_decisions decision ON decision.id = state.decision_id
  JOIN public.case_law_sources source ON source.id = decision.source_id
  WHERE state.jurisdiction = requested_country AND state.pending_since IS NOT NULL
    AND decision.country = requested_country AND decision.language = requested_language
    AND decision.redacted_at IS NULL AND decision.content_hash IS NOT NULL
    AND NOT (decision.content_hash = ANY (empty_content_hashes))
    AND NOT coalesce(state.payload_class_input_digest = state.desired_input_digest
      AND state.payload_class IN ('empty_envelope', 'unusable'), false)
    AND (source.descriptor IS NULL OR source.descriptor ->> 'allowsRedistribution' = 'true')
    AND jsonb_extract_path_text(decision.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true';
END;
$function$;--> statement-breakpoint

-- Raising the floor turns every extraction published below it stale. The
-- clock counts only queued work, so a raise that would leave such a row
-- unqueued is refused; queued rows are already counted and re-extracted.
CREATE OR REPLACE FUNCTION public.set_case_law_provision_extraction_revision(
  target_jurisdiction varchar,
  desired integer,
  min_current integer
)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  previous_floor integer;
BEGIN
  SELECT revision.min_current_revision INTO previous_floor
  FROM public.case_law_provision_extraction_revisions revision
  WHERE revision.jurisdiction = target_jurisdiction
  FOR UPDATE;
  INSERT INTO public.case_law_provision_extraction_revisions AS revision
    ("jurisdiction", "desired_revision", "min_current_revision")
  VALUES (target_jurisdiction, desired, min_current)
  ON CONFLICT ON CONSTRAINT "case_law_provision_extraction_revisions_pkey" DO UPDATE
  SET "desired_revision" = EXCLUDED."desired_revision",
      "min_current_revision" = EXCLUDED."min_current_revision";
  IF min_current > coalesce(previous_floor, 0) AND EXISTS (
    SELECT 1 FROM public.case_law_provision_extractions state
    WHERE state.published_jurisdiction = target_jurisdiction
      AND state.published_revision < min_current
      AND state.due_at IS NULL
  ) THEN
    RAISE EXCEPTION 'provision extractions of % published below revision % are not queued for re-extraction',
      target_jurisdiction, min_current
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END;
$function$;
