SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint

-- A court's decisions per year, month and day, and its undated ones, by
-- source. The source policy is not stored: the reader's row policy applies
-- it, as for the population counts.
CREATE TABLE public.case_law_calendar_counts (
  country varchar(3) NOT NULL,
  court varchar(512) NOT NULL,
  granularity text NOT NULL,
  period date NOT NULL,
  source_id uuid NOT NULL,
  total integer NOT NULL,
  CONSTRAINT case_law_calendar_counts_pkey PRIMARY KEY (country, court, granularity, period, source_id),
  CONSTRAINT case_law_calendar_counts_total_positive CHECK (total > 0),
  CONSTRAINT case_law_calendar_counts_granularity_valid CHECK (granularity IN ('year', 'month', 'day', 'undated'))
);--> statement-breakpoint
CREATE TABLE public.case_law_calendar_deltas (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  country varchar(3) NOT NULL,
  court varchar(512) NOT NULL,
  granularity text NOT NULL,
  period date NOT NULL,
  source_id uuid NOT NULL,
  delta integer NOT NULL,
  CONSTRAINT case_law_calendar_deltas_nonzero CHECK (delta <> 0),
  CONSTRAINT case_law_calendar_deltas_granularity_valid CHECK (granularity IN ('year', 'month', 'day', 'undated'))
);--> statement-breakpoint
-- The decisions counted, one row each while published: the replay checkpoint
-- that keeps a backfill and a concurrent write from counting one twice.
CREATE TABLE public.case_law_calendar_projections (
  decision_id uuid PRIMARY KEY,
  source_id uuid NOT NULL,
  country varchar(3) NOT NULL,
  court varchar(512) NOT NULL,
  decision_date date
);--> statement-breakpoint
CREATE TABLE public.case_law_calendar_seed_state (
  slot integer PRIMARY KEY CONSTRAINT case_law_calendar_seed_singleton CHECK (slot = 0),
  cursor uuid,
  source_id uuid,
  phase text NOT NULL DEFAULT 'scan',
  folded_at timestamptz,
  -- Every queue identity at or below this is folded or was never committed:
  -- the identity sequence minus this bounds the pending backlog from above.
  folded_through bigint NOT NULL DEFAULT 0,
  -- The highest identity handed out when the fold last looked, and the first
  -- transaction id not yet started then: once every transaction below it has
  -- ended, no identity up to that one can still commit unseen.
  unsettled_upto bigint,
  unsettled_until bigint,
  CONSTRAINT case_law_calendar_seed_phase_valid CHECK (phase IN ('scan', 'fold', 'complete'))
);--> statement-breakpoint
INSERT INTO public.case_law_calendar_seed_state (slot) VALUES (0);--> statement-breakpoint

ALTER TABLE public.case_law_calendar_counts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_counts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_deltas ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_deltas FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_projections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_projections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_seed_state ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE public.case_law_calendar_seed_state FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.case_law_calendar_counts, public.case_law_calendar_deltas, public.case_law_calendar_projections, public.case_law_calendar_seed_state FROM stella;--> statement-breakpoint
CREATE POLICY case_law_calendar_count_owner_access ON public.case_law_calendar_counts FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_counts'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_counts'::regclass));--> statement-breakpoint
CREATE POLICY case_law_calendar_delta_owner_access ON public.case_law_calendar_deltas FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_deltas'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_deltas'::regclass));--> statement-breakpoint
CREATE POLICY case_law_calendar_projection_owner_access ON public.case_law_calendar_projections FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_projections'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_projections'::regclass));--> statement-breakpoint
CREATE POLICY case_law_calendar_seed_owner_access ON public.case_law_calendar_seed_state FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_seed_state'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_seed_state'::regclass));--> statement-breakpoint
CREATE POLICY public_law_reader_access ON public.case_law_calendar_counts FOR SELECT TO stella_public_law_reader
  USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
    AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));--> statement-breakpoint
GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts TO stella_public_law_reader;--> statement-breakpoint
CREATE POLICY public_law_reader_access ON public.case_law_calendar_deltas FOR SELECT TO stella_public_law_reader
  USING (EXISTS (SELECT 1 FROM public.case_law_sources s WHERE s.id = source_id
    AND (s.descriptor IS NULL OR s.descriptor->>'allowsRedistribution' = 'true')));--> statement-breakpoint
GRANT SELECT (id, country, court, granularity, period, source_id, delta) ON public.case_law_calendar_deltas TO stella_public_law_reader;--> statement-breakpoint

-- Whether the pending queue is inside the window the population counts use
-- (16,384 deltas), read without touching the queue: identities handed out
-- minus the settled frontier. An identity an open transaction holds stays
-- above the frontier until that transaction has ended, so it is counted.
-- stella-migration-safety: reviewed security-definer - read-only bounded backlog assertion with fixed search path; exposes no queue rows or operational checkpoint
CREATE FUNCTION public.case_law_calendar_fold_within_window()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(pg_sequence_last_value(pg_get_serial_sequence('public.case_law_calendar_deltas', 'id')::regclass), 0)
    - seed.folded_through <= 16384
  FROM public.case_law_calendar_seed_state seed WHERE seed.slot = 0
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_calendar_fold_within_window() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_calendar_fold_within_window() TO stella_public_law_reader;--> statement-breakpoint

-- Folded counts plus the whole pending queue: what the census compares with
-- the walk. Requests read the folded counts alone and never the queue.
CREATE VIEW public.case_law_calendar_counts_live WITH (security_invoker = true) AS
SELECT country, court, granularity, period, source_id, sum(total)::integer AS total
FROM (
  SELECT country, court, granularity, period, source_id, total FROM public.case_law_calendar_counts
  UNION ALL
  SELECT country, court, granularity, period, source_id, delta AS total FROM public.case_law_calendar_deltas
) calendar
GROUP BY country, court, granularity, period, source_id
HAVING sum(total) <> 0;--> statement-breakpoint
GRANT SELECT (country, court, granularity, period, source_id, total) ON public.case_law_calendar_counts_live TO stella_public_law_reader;--> statement-breakpoint

-- Projection rows become grouped signed deltas: a year, a month and a day row
-- for a dated decision, an undated row otherwise. Writers never lock a counter.
-- stella-migration-safety: reviewed security-definer - trigger-only function with fixed search path and PUBLIC execute revoked; appends only derived public calendar deltas
CREATE FUNCTION public.apply_case_law_calendar_projection()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  delta_sql text;
BEGIN
  delta_sql := CASE TG_OP
    WHEN 'INSERT' THEN 'SELECT source_id, country, court, decision_date, 1 AS delta FROM new_calendar_projections'
    WHEN 'DELETE' THEN 'SELECT source_id, country, court, decision_date, -1 AS delta FROM old_calendar_projections'
    WHEN 'UPDATE' THEN 'SELECT source_id, country, court, decision_date, 1 AS delta FROM new_calendar_projections UNION ALL SELECT source_id, country, court, decision_date, -1 AS delta FROM old_calendar_projections'
  END;
  EXECUTE 'INSERT INTO public.case_law_calendar_deltas (country, court, granularity, period, source_id, delta)
    SELECT projection_rows.country, projection_rows.court, buckets.granularity, buckets.period, projection_rows.source_id, sum(projection_rows.delta)::integer
    FROM (' || delta_sql || ') projection_rows
    CROSS JOIN LATERAL (
      SELECT ''year''::text AS granularity, date_trunc(''year'', projection_rows.decision_date)::date AS period
      WHERE projection_rows.decision_date IS NOT NULL
      UNION ALL SELECT ''month'', date_trunc(''month'', projection_rows.decision_date)::date
      WHERE projection_rows.decision_date IS NOT NULL
      UNION ALL SELECT ''day'', projection_rows.decision_date
      WHERE projection_rows.decision_date IS NOT NULL
      UNION ALL SELECT ''undated'', ''-infinity''::date
      WHERE projection_rows.decision_date IS NULL
    ) buckets
    GROUP BY projection_rows.country, projection_rows.court, buckets.granularity, buckets.period, projection_rows.source_id
    HAVING sum(projection_rows.delta) <> 0';
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.apply_case_law_calendar_projection() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER case_law_calendar_projection_insert
AFTER INSERT ON public.case_law_calendar_projections
REFERENCING NEW TABLE AS new_calendar_projections
FOR EACH STATEMENT EXECUTE FUNCTION public.apply_case_law_calendar_projection();--> statement-breakpoint
CREATE TRIGGER case_law_calendar_projection_update
AFTER UPDATE ON public.case_law_calendar_projections
REFERENCING NEW TABLE AS new_calendar_projections OLD TABLE AS old_calendar_projections
FOR EACH STATEMENT EXECUTE FUNCTION public.apply_case_law_calendar_projection();--> statement-breakpoint
CREATE TRIGGER case_law_calendar_projection_delete
AFTER DELETE ON public.case_law_calendar_projections
REFERENCING OLD TABLE AS old_calendar_projections
FOR EACH STATEMENT EXECUTE FUNCTION public.apply_case_law_calendar_projection();--> statement-breakpoint

-- A published decision has one projection row with its court and date; any
-- other decision has none. Publication is the published view's predicate; a
-- `-infinity` date is undated, as the walk's coalesce reads it.
-- stella-migration-safety: reviewed security-definer - trigger-only function with fixed search path and PUBLIC execute revoked; only projects transition-table decisions in their transaction
CREATE FUNCTION public.project_case_law_calendar_decision()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  -- Ids as an array: a transition table has no statistics, and a join
  -- against it could scan every projection per row. An array is one primary
  -- key probe per id at any batch size.
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public.case_law_calendar_projections p
    WHERE p.decision_id = ANY (ARRAY(SELECT d.id FROM old_calendar_decisions d));
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.case_law_calendar_projections (decision_id, source_id, country, court, decision_date)
    SELECT d.id, d.source_id, d.country, d.court, nullif(d.decision_date, '-infinity'::date)
    FROM new_calendar_decisions d
    WHERE public.case_law_statute_citation_is_published(d.metadata, d.redacted_at)
    ORDER BY d.id
    ON CONFLICT ON CONSTRAINT case_law_calendar_projections_pkey DO NOTHING;
    RETURN NULL;
  END IF;
  -- An update touches a projection only for a row whose identity, source,
  -- country, court, date or publication changed: any other update reads the
  -- two transition tables and writes nothing. (A column list cannot narrow a
  -- trigger that keeps transition tables.) A row whose id changed leaves its
  -- old projection behind, so that one goes first.
  DELETE FROM public.case_law_calendar_projections p
  WHERE p.decision_id = ANY (ARRAY(
    SELECT o.id FROM old_calendar_decisions o
    WHERE NOT EXISTS (SELECT 1 FROM new_calendar_decisions n WHERE n.id = o.id)
    UNION ALL
    SELECT n.id FROM new_calendar_decisions n
    JOIN old_calendar_decisions o ON o.id = n.id
    WHERE public.case_law_statute_citation_is_published(o.metadata, o.redacted_at)
      AND NOT public.case_law_statute_citation_is_published(n.metadata, n.redacted_at)
  ));
  INSERT INTO public.case_law_calendar_projections AS projection (decision_id, source_id, country, court, decision_date)
  SELECT n.id, n.source_id, n.country, n.court, nullif(n.decision_date, '-infinity'::date)
  FROM new_calendar_decisions n
  LEFT JOIN old_calendar_decisions o ON o.id = n.id
  WHERE public.case_law_statute_citation_is_published(n.metadata, n.redacted_at)
    AND (o.id IS NULL
      OR NOT public.case_law_statute_citation_is_published(o.metadata, o.redacted_at)
      OR (n.source_id, n.country, n.court, nullif(n.decision_date, '-infinity'::date))
        IS DISTINCT FROM (o.source_id, o.country, o.court, nullif(o.decision_date, '-infinity'::date)))
  ORDER BY n.id
  ON CONFLICT ON CONSTRAINT case_law_calendar_projections_pkey DO UPDATE SET source_id = EXCLUDED.source_id, country = EXCLUDED.country, court = EXCLUDED.court, decision_date = EXCLUDED.decision_date
  WHERE (projection.source_id, projection.country, projection.court, projection.decision_date)
    IS DISTINCT FROM (EXCLUDED.source_id, EXCLUDED.country, EXCLUDED.court, EXCLUDED.decision_date);
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.project_case_law_calendar_decision() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER case_law_calendar_decision_write
AFTER INSERT ON public.case_law_decisions REFERENCING NEW TABLE AS new_calendar_decisions
FOR EACH STATEMENT EXECUTE FUNCTION public.project_case_law_calendar_decision();--> statement-breakpoint
CREATE TRIGGER case_law_calendar_decision_update
AFTER UPDATE ON public.case_law_decisions REFERENCING NEW TABLE AS new_calendar_decisions OLD TABLE AS old_calendar_decisions
FOR EACH STATEMENT EXECUTE FUNCTION public.project_case_law_calendar_decision();--> statement-breakpoint
CREATE TRIGGER case_law_calendar_decision_delete
AFTER DELETE ON public.case_law_decisions REFERENCING OLD TABLE AS old_calendar_decisions
FOR EACH STATEMENT EXECUTE FUNCTION public.project_case_law_calendar_decision();--> statement-breakpoint

-- One fold batch, for a caller that holds the fold lock. Selected ids are a
-- batch, never a commit watermark: an identity an open transaction holds is
-- invisible here, so the frontier only moves past it once every transaction
-- that could hold it has ended.
CREATE FUNCTION public.fold_case_law_calendar_batch(batch_size integer)
RETURNS TABLE(folded integer, done boolean)
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  selected_ids bigint[];
  folded_totals jsonb;
  state public.case_law_calendar_seed_state;
BEGIN
  IF batch_size IS NULL OR batch_size < 1 OR batch_size > 2048 THEN RAISE EXCEPTION 'Invalid calendar fold batch size'; END IF;
  SELECT array_agg(id) INTO selected_ids FROM (
    SELECT id FROM public.case_law_calendar_deltas ORDER BY id LIMIT batch_size
  ) batch;
  SELECT jsonb_agg(to_jsonb(next_total) ORDER BY country, court, granularity, period, source_id)
  INTO folded_totals
  FROM (
    SELECT changes.country, changes.court, changes.granularity, changes.period, changes.source_id,
      coalesce(counts.total, 0) + changes.delta AS total
    FROM (
      SELECT country, court, granularity, period, source_id, sum(delta)::integer AS delta
      FROM public.case_law_calendar_deltas WHERE id = ANY(selected_ids)
      GROUP BY country, court, granularity, period, source_id HAVING sum(delta) <> 0
    ) changes
    LEFT JOIN public.case_law_calendar_counts counts USING (country, court, granularity, period, source_id)
  ) next_total;
  IF folded_totals IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(folded_totals)
      AS totals(total integer) WHERE total < 0) THEN
      RAISE EXCEPTION 'Case-law calendar fold would produce a negative count' USING ERRCODE = '22000';
    END IF;
    INSERT INTO public.case_law_calendar_counts (country, court, granularity, period, source_id, total)
    SELECT country, court, granularity, period, source_id, total
    FROM jsonb_to_recordset(folded_totals)
      AS totals(country varchar(3), court varchar(512), granularity text, period date, source_id uuid, total integer)
    WHERE total > 0 ORDER BY country, court, granularity, period, source_id
    ON CONFLICT ON CONSTRAINT case_law_calendar_counts_pkey DO UPDATE SET total = EXCLUDED.total;
    DELETE FROM public.case_law_calendar_counts counts
    USING jsonb_to_recordset(folded_totals)
      AS totals(country varchar(3), court varchar(512), granularity text, period date, source_id uuid, total integer)
    WHERE totals.total = 0 AND counts.country = totals.country AND counts.court = totals.court
      AND counts.granularity = totals.granularity AND counts.period = totals.period
      AND counts.source_id = totals.source_id;
  END IF;
  IF selected_ids IS NOT NULL THEN
    DELETE FROM public.case_law_calendar_deltas WHERE id = ANY(selected_ids);
  END IF;
  SELECT * INTO STRICT state FROM public.case_law_calendar_seed_state WHERE slot = 0 FOR UPDATE;
  -- Settle the last look once every transaction that could hold an identity
  -- up to it has ended: each such identity is now visible or gone.
  IF state.unsettled_until IS NOT NULL
    AND pg_snapshot_xmin(pg_current_snapshot())::text::bigint >= state.unsettled_until THEN
    state.folded_through := greatest(state.folded_through, least(state.unsettled_upto,
      coalesce((SELECT min(id) FROM public.case_law_calendar_deltas) - 1, state.unsettled_upto)));
    state.unsettled_upto := NULL;
    state.unsettled_until := NULL;
  END IF;
  -- Look again. Every writer of the queue already has a transaction id when
  -- it draws an identity (it wrote a decision or a projection first), so the
  -- identities read here belong to transactions below the snapshot taken next.
  IF state.unsettled_until IS NULL THEN
    state.unsettled_upto := coalesce(pg_sequence_last_value(pg_get_serial_sequence('public.case_law_calendar_deltas', 'id')::regclass), 0);
    state.unsettled_until := pg_snapshot_xmax(pg_current_snapshot())::text::bigint;
  END IF;
  UPDATE public.case_law_calendar_seed_state
  SET folded_at = CASE WHEN selected_ids IS NULL THEN folded_at ELSE clock_timestamp() END,
    folded_through = state.folded_through,
    unsettled_upto = state.unsettled_upto, unsettled_until = state.unsettled_until
  WHERE slot = 0;
  RETURN QUERY SELECT coalesce(cardinality(selected_ids), 0), NOT EXISTS (SELECT 1 FROM public.case_law_calendar_deltas);
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fold_case_law_calendar_batch(integer) FROM PUBLIC;--> statement-breakpoint

-- The fold owner: one batch under the fold lock, or `busy` while another
-- holder (a seed batch) has it. Lock order in every calendar path: the fold
-- lock, then the seed state row (`fold_case_law_calendar_batch` takes it).
CREATE FUNCTION public.fold_case_law_calendar_counts(batch_size integer)
RETURNS TABLE(folded integer, done boolean, busy boolean)
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('case-law-calendar-fold')) THEN
    RETURN QUERY SELECT 0, false, true;
    RETURN;
  END IF;
  RETURN QUERY SELECT batch.folded, batch.done, false FROM public.fold_case_law_calendar_batch(batch_size) batch;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fold_case_law_calendar_counts(integer) FROM PUBLIC;--> statement-breakpoint

-- Inserts projections only, never rewriting one: a decision a writer has
-- projected already keeps its row, so nothing is counted twice. Batches lock
-- decisions as the write trigger's transaction does and end at the first
-- decision another transaction holds.
CREATE FUNCTION public.seed_case_law_calendar_counts(batch_size integer)
RETURNS TABLE(cursor uuid, processed integer, done boolean)
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  seed public.case_law_calendar_seed_state;
  batch_cursor uuid;
  batch_count integer := 0;
  candidate_count integer := 0;
  fold_done boolean;
BEGIN
  IF batch_size IS NULL OR batch_size < 1 OR batch_size > 2048 THEN RAISE EXCEPTION 'Invalid calendar seed batch size'; END IF;
  -- Lock order, the same in every calendar path: the fold lock, then the
  -- seed state row. The fold owner takes them in that order too, so a seed
  -- batch and a fold step never wait on each other in a cycle; while a batch
  -- holds the fold lock, the owner's try finds it busy and comes back.
  PERFORM pg_advisory_xact_lock(hashtext('case-law-calendar-fold'));
  SELECT * INTO STRICT seed FROM public.case_law_calendar_seed_state WHERE slot = 0 FOR UPDATE;
  IF seed.phase = 'complete' THEN RETURN QUERY SELECT seed.cursor, 0, true; RETURN; END IF;
  IF seed.phase = 'scan' THEN
    IF seed.source_id IS NULL THEN
      SELECT id INTO seed.source_id FROM public.case_law_sources ORDER BY id LIMIT 1;
      IF seed.source_id IS NULL THEN seed.phase := 'fold'; END IF;
    END IF;
    IF seed.phase = 'scan' THEN
      EXECUTE 'SELECT d.id FROM public.case_law_decisions d WHERE d.source_id = $2 '
        || CASE WHEN seed.cursor IS NULL THEN '' ELSE 'AND d.id > $1 ' END ||
        'ORDER BY d.id LIMIT 1 FOR UPDATE OF d'
      USING seed.cursor, seed.source_id;
      EXECUTE 'WITH candidates AS MATERIALIZED (
        SELECT d.id FROM public.case_law_decisions d WHERE d.source_id = $3 '
        || CASE WHEN seed.cursor IS NULL THEN '' ELSE 'AND d.id > $2 ' END ||
        'ORDER BY d.id LIMIT $1
      ), locked AS MATERIALIZED (
        SELECT d.id, d.source_id, d.country, d.court, d.decision_date, d.metadata, d.redacted_at
        FROM public.case_law_decisions d
        WHERE d.id IN (SELECT id FROM candidates) FOR UPDATE OF d SKIP LOCKED
      ), first_skipped AS (
        SELECT c.id FROM candidates c
        WHERE NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = c.id)
        ORDER BY c.id LIMIT 1
      ), batch AS MATERIALIZED (
        SELECT l.* FROM locked l
        WHERE NOT EXISTS (SELECT 1 FROM first_skipped)
          OR l.id < (SELECT id FROM first_skipped)
      ), projected AS (
        INSERT INTO public.case_law_calendar_projections (decision_id, source_id, country, court, decision_date)
        SELECT b.id, b.source_id, b.country, b.court, nullif(b.decision_date, ''-infinity''::date) FROM batch b
        WHERE public.case_law_statute_citation_is_published(b.metadata, b.redacted_at)
        ORDER BY b.id
        ON CONFLICT ON CONSTRAINT case_law_calendar_projections_pkey DO NOTHING
      ) SELECT (SELECT count(*)::integer FROM candidates), max(id::text)::uuid, count(*)::integer FROM batch'
      INTO candidate_count, batch_cursor, batch_count USING batch_size, seed.cursor, seed.source_id;
      IF candidate_count = 0 THEN
        SELECT id INTO seed.source_id FROM public.case_law_sources WHERE id > seed.source_id ORDER BY id LIMIT 1;
        seed.cursor := NULL;
        IF seed.source_id IS NULL THEN seed.phase := 'fold'; END IF;
      ELSIF batch_count > 0 THEN
        seed.cursor := batch_cursor;
      END IF;
    END IF;
  END IF;
  -- Drain what this batch emitted before it commits, waiting for the fold
  -- lock rather than skipping: the seed never leaves its deltas to the queue,
  -- so it cannot hold other decision maintenance or turn readiness off.
  -- A batch is at most 256 decisions (about 770 deltas), and admission holds
  -- the seed while more than 8,192 are pending, so four fold batches cover
  -- its own deltas and everything queued ahead of them. The fold lock is
  -- already held from the top of this function.
  SELECT result.done INTO STRICT fold_done FROM public.fold_case_law_calendar_batch(2048) result;
  IF NOT fold_done THEN
    SELECT result.done INTO STRICT fold_done FROM public.fold_case_law_calendar_batch(2048) result;
  END IF;
  IF NOT fold_done THEN
    SELECT result.done INTO STRICT fold_done FROM public.fold_case_law_calendar_batch(2048) result;
  END IF;
  IF NOT fold_done THEN
    SELECT result.done INTO STRICT fold_done FROM public.fold_case_law_calendar_batch(2048) result;
  END IF;
  IF seed.phase = 'fold' AND fold_done THEN seed.phase := 'complete'; END IF;
  UPDATE public.case_law_calendar_seed_state s
  SET cursor = seed.cursor, source_id = seed.source_id, phase = seed.phase WHERE slot = 0;
  RETURN QUERY SELECT seed.cursor, batch_count, seed.phase = 'complete';
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.seed_case_law_calendar_counts(integer) FROM PUBLIC;--> statement-breakpoint

-- Whether the calendar holds every published decision of a country: the
-- population seed is complete (its country rows name every source publishing
-- there), and every such source is behind the calendar seed cursor (sources
-- are scanned in id order).
-- stella-migration-safety: reviewed security-definer - read-only readiness verdict with fixed search path; returns one boolean and exposes no cursor, source or count
CREATE FUNCTION public.case_law_calendar_seeded(country text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT (SELECT population.phase = 'complete' FROM public.case_law_population_seed_state population WHERE population.slot = 0)
    AND (
      seed.phase <> 'scan'
      OR NOT EXISTS (
        SELECT 1 FROM public.case_law_population_counts population
        WHERE population.kind = 'country' AND population.country = case_law_calendar_seeded.country
          AND population.value = case_law_calendar_seeded.country
          AND (seed.source_id IS NULL OR population.source_id >= seed.source_id)
      )
    )
  FROM public.case_law_calendar_seed_state seed WHERE seed.slot = 0
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_calendar_seeded(text) FROM PUBLIC;--> statement-breakpoint

-- Whether the folded counts answer a request for a country: it is seeded,
-- and the fold is no further behind than the population counts' window.
-- stella-migration-safety: reviewed security-definer - read-only readiness verdict with fixed search path; returns one boolean and exposes no cursor, source or count
CREATE FUNCTION public.case_law_calendar_ready(country text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT public.case_law_calendar_fold_within_window()
    AND public.case_law_calendar_seeded(case_law_calendar_ready.country)
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_calendar_ready(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_calendar_ready(text) TO stella_public_law_reader;
