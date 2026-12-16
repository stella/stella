SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Adds or subtracts any number of equal citations at once. A citation counts
-- at most once in each direction: the limit says so to the planner.
CREATE OR REPLACE FUNCTION apply_decision_citation_stats(
  citation case_law_citations, citing case_law_decisions, cited case_law_decisions, delta integer
) RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE missing uuid;
BEGIN
  IF delta IS NULL OR delta = 0 THEN
    RAISE EXCEPTION 'decision citation projection needs a difference';
  END IF;
  IF delta > 0 THEN
    INSERT INTO case_law_decision_citation_stats
    SELECT c.decision_id, c.direction, c.related_year, c.related_country, c.related_source_id, c.polarity, delta
    FROM (SELECT * FROM decision_citation_stats_contributions(citation, citing, cited) LIMIT 2) c
    JOIN case_law_decision_citation_stats_state s ON s.decision_id = c.decision_id
    WHERE s.status = 'exact'
    ON CONFLICT ON CONSTRAINT case_law_decision_citation_stats_bucket_key
    DO UPDATE SET count = case_law_decision_citation_stats.count + EXCLUDED.count;
    RETURN;
  END IF;

  -- A bucket these citations were all of goes; a larger one is lowered; one
  -- that holds fewer does not hold them, as if it were missing.
  WITH contribution AS MATERIALIZED (
    SELECT c.* FROM (SELECT * FROM decision_citation_stats_contributions(citation, citing, cited) LIMIT 2) c
    JOIN case_law_decision_citation_stats_state s ON s.decision_id = c.decision_id
    WHERE s.status = 'exact'
  ), emptied AS (
    DELETE FROM case_law_decision_citation_stats b USING contribution c
    WHERE b.decision_id = c.decision_id AND b.direction = c.direction AND b.related_year = c.related_year
      AND b.related_country IS NOT DISTINCT FROM c.related_country
      AND b.related_source_id IS NOT DISTINCT FROM c.related_source_id
      AND b.polarity = c.polarity AND b.count = -delta
    RETURNING b.decision_id, b.direction
  ), lowered AS (
    UPDATE case_law_decision_citation_stats b SET count = b.count + delta FROM contribution c
    WHERE b.decision_id = c.decision_id AND b.direction = c.direction AND b.related_year = c.related_year
      AND b.related_country IS NOT DISTINCT FROM c.related_country
      AND b.related_source_id IS NOT DISTINCT FROM c.related_source_id
      AND b.polarity = c.polarity AND b.count > -delta
    RETURNING b.decision_id, b.direction
  )
  SELECT c.decision_id INTO missing FROM contribution c
  WHERE NOT EXISTS (
    SELECT 1 FROM (SELECT * FROM emptied UNION ALL SELECT * FROM lowered) b
    WHERE b.decision_id = c.decision_id AND b.direction = c.direction
  )
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'decision citation projection missing for %', missing;
  END IF;
END;
$$;--> statement-breakpoint

-- The citation statistics take their locks once per statement: the rows of
-- every decision its citations touch in id order, then their stripes in key
-- order. A statement over many citations never goes back for an earlier one.
CREATE OR REPLACE FUNCTION sync_decision_citation_stats_edge() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  citings uuid[]; citeds uuid[]; polarities text[]; deltas integer[];
  touched uuid[]; lock_key integer; change record;
  citation case_law_citations; citing case_law_decisions; cited case_law_decisions;
BEGIN
  -- Only what the statistics count, precedent citations, as one net
  -- difference per distinct value: a statement that moves none of it ends
  -- here without a lock. The update sums both tables instead of joining them,
  -- so a plan cached for one row stays linear over many.
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(citing_decision_id), array_agg(cited_decision_id), array_agg(polarity), array_agg(delta)
    INTO citings, citeds, polarities, deltas
    FROM (
      SELECT citing_decision_id, cited_decision_id, polarity, count(*)::integer AS delta
      FROM new_edges WHERE kind = 'precedent' GROUP BY 1, 2, 3
    ) edge;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(citing_decision_id), array_agg(cited_decision_id), array_agg(polarity), array_agg(delta)
    INTO citings, citeds, polarities, deltas
    FROM (
      SELECT citing_decision_id, cited_decision_id, polarity, -count(*)::integer AS delta
      FROM old_edges WHERE kind = 'precedent' GROUP BY 1, 2, 3
    ) edge;
  ELSE
    SELECT array_agg(citing_decision_id), array_agg(cited_decision_id), array_agg(polarity), array_agg(delta)
    INTO citings, citeds, polarities, deltas
    FROM (
      SELECT citing_decision_id, cited_decision_id, polarity, sum(side)::integer AS delta
      FROM (
        SELECT citing_decision_id, cited_decision_id, polarity, -1 AS side
        FROM old_edges WHERE kind = 'precedent'
        UNION ALL
        SELECT citing_decision_id, cited_decision_id, polarity, 1
        FROM new_edges WHERE kind = 'precedent'
      ) sides
      GROUP BY 1, 2, 3 HAVING sum(side) <> 0
    ) edge;
  END IF;
  IF deltas IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT array_agg(DISTINCT id) INTO touched FROM unnest(citings || citeds) id WHERE id IS NOT NULL;
  -- The rows keep a decision's update from missing an edge written beside it.
  PERFORM 1 FROM case_law_decisions WHERE id = ANY(touched) ORDER BY id FOR NO KEY UPDATE;
  FOR lock_key IN
    SELECT DISTINCT (hashtextextended('decision-citation-stats:' || id::text, 0) & 127)::integer AS key
    FROM unnest(touched) id ORDER BY key
  LOOP
    PERFORM pg_advisory_xact_lock(19053, lock_key);
  END LOOP;

  -- What left is subtracted before what came is added.
  citation.kind := 'precedent';
  FOR change IN
    SELECT * FROM unnest(citings, citeds, polarities, deltas)
      AS edge(citing_id, cited_id, polarity, delta)
    ORDER BY delta
  LOOP
    citation.citing_decision_id := change.citing_id;
    citation.cited_decision_id := change.cited_id;
    citation.polarity := change.polarity;
    SELECT * INTO citing FROM case_law_decisions WHERE id = change.citing_id;
    SELECT * INTO cited FROM case_law_decisions WHERE id = change.cited_id;
    PERFORM apply_decision_citation_stats(citation, citing, cited, change.delta);
  END LOOP;
  RETURN NULL;
END;
$$;--> statement-breakpoint

CREATE OR REPLACE TRIGGER case_law_citation_stats_edge_insert AFTER INSERT ON case_law_citations
REFERENCING NEW TABLE AS new_edges
FOR EACH STATEMENT EXECUTE FUNCTION sync_decision_citation_stats_edge();--> statement-breakpoint
CREATE OR REPLACE TRIGGER case_law_citation_stats_edge_delete AFTER DELETE ON case_law_citations
REFERENCING OLD TABLE AS old_edges
FOR EACH STATEMENT EXECUTE FUNCTION sync_decision_citation_stats_edge();--> statement-breakpoint
CREATE OR REPLACE TRIGGER case_law_citation_stats_edge_update AFTER UPDATE ON case_law_citations
REFERENCING OLD TABLE AS old_edges NEW TABLE AS new_edges
FOR EACH STATEMENT EXECUTE FUNCTION sync_decision_citation_stats_edge();--> statement-breakpoint

-- A recount takes its decision's row only as its foreign keys do, which no
-- statistics trigger waits for, and before the stripe: taken after it, a
-- writer that holds the row and takes the stripe next would wait in a circle.
CREATE OR REPLACE FUNCTION lock_decision_citation_stats(target uuid) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM case_law_decisions WHERE id = target FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'decision citation stats target does not exist: %', target;
  END IF;
  PERFORM pg_advisory_xact_lock(19053, (hashtextextended('decision-citation-stats:' || target::text, 0) & 127)::integer);
END;
$$;
