SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A row absorbed into another decision awaits no text: the decision it went
-- into holds it. Rows projected from here on leave the pending-text bucket
-- while they carry the absorption record.
CREATE OR REPLACE FUNCTION public.case_law_population_buckets(decision public.case_law_decisions)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'value', value)), '[]'::jsonb)
  FROM (
    SELECT 'country' AS kind, decision.country::text AS value
    WHERE public.case_law_statute_citation_is_published(decision.metadata, decision.redacted_at)
    UNION ALL SELECT 'court', decision.court
    WHERE public.case_law_statute_citation_is_published(decision.metadata, decision.redacted_at)
    UNION ALL SELECT 'year', to_char(decision.decision_date, 'YYYY')
    WHERE public.case_law_statute_citation_is_published(decision.metadata, decision.redacted_at)
      AND decision.decision_date IS NOT NULL
    UNION ALL SELECT 'coverage-year', extract(year FROM decision.decision_date)::integer::text
    WHERE public.case_law_statute_citation_is_published(decision.metadata, decision.redacted_at)
      AND (
  decision.decision_date >= make_date(1600, 1, 1)
  AND (decision.decision_date >= make_date(1800, 1, 1) OR decision.country IN ('GBR', 'USA'))
  AND decision.decision_date < ((now() AT TIME ZONE 'UTC')::date
         + 2)
) AND coalesce(extract(year FROM decision.decision_date) >=
    (public.decision_docket_filing_year(decision.case_number, decision.country)->>'year')::integer, true)
    UNION ALL SELECT 'pending-text', ''
    WHERE decision.redacted_at IS NULL AND decision.fulltext IS NULL
      AND jsonb_extract_path_text(decision.metadata, '_stellaPartialObservation', 'isListingOnly') = 'true'
      AND (decision.metadata -> '_stellaAbsorbedInto' ->> 'decisionId') IS NULL
  ) buckets
$function$;
