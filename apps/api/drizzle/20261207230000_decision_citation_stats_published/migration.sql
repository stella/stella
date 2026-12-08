SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint

-- A decision counts toward citation totals only while it is published: not
-- redacted and not listing-only, the predicate of case_law_published_decisions.
CREATE OR REPLACE FUNCTION decision_citation_stats_contributions(
  citation case_law_citations, citing case_law_decisions, cited case_law_decisions
) RETURNS TABLE (
  decision_id uuid, direction text, related_year integer,
  related_country varchar(3), related_source_id uuid, polarity varchar(16)
) LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT citation.cited_decision_id, 'incoming',
    coalesce(extract(year FROM citing.decision_date)::integer, 0),
    citing.country, citing.source_id, coalesce(citation.polarity, 'unknown')
  WHERE citation.kind = 'precedent' AND citation.cited_decision_id IS NOT NULL
    AND citing.id IS NOT NULL
    AND citing.redacted_at IS NULL
    AND jsonb_extract_path_text(citing.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true'
  UNION ALL
  SELECT citation.citing_decision_id, 'outgoing', 0,
    cited.country, cited.source_id,
    coalesce(citation.polarity, 'unknown')
  WHERE citation.kind = 'precedent' AND citing.id IS NOT NULL
    AND (citation.cited_decision_id IS NULL OR (
      cited.id IS NOT NULL
      AND cited.redacted_at IS NULL
      AND jsonb_extract_path_text(cited.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true'
    ))
$$;--> statement-breakpoint

-- Redacting a decision moves its contributions like any other change to
-- whether it is published.
CREATE OR REPLACE TRIGGER case_law_citation_stats_decision_update
BEFORE UPDATE OF source_id, metadata, country, decision_date, redacted_at ON case_law_decisions
FOR EACH ROW
WHEN (ROW(OLD.source_id, OLD.country, extract(year FROM OLD.decision_date),
  OLD.redacted_at IS NULL
    AND jsonb_extract_path_text(OLD.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true')
IS DISTINCT FROM ROW(NEW.source_id, NEW.country, extract(year FROM NEW.decision_date),
  NEW.redacted_at IS NULL
    AND jsonb_extract_path_text(NEW.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true'))
EXECUTE FUNCTION sync_decision_citation_stats_decision();--> statement-breakpoint

-- Totals kept under the earlier rule are recounted under this one.
SELECT refresh_decision_citation_stats(decision_id)
FROM case_law_decision_citation_stats_state
WHERE status = 'exact'
ORDER BY decision_id;
