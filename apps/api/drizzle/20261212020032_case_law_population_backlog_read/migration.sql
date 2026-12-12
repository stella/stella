-- requires: 20261101022151_case_law_population_counts
-- requires: 20261201195600_case_law_calendar_counts
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

-- Identity gaps can only overestimate the oldest-first queues. Each span
-- needs two index probes regardless of queue size.
-- stella-migration-safety: reviewed security-definer - fixed search path and bounded aggregate only, with no queue rows exposed
CREATE FUNCTION public.case_law_population_maintenance_backlog(cap integer)
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF cap IS NULL OR cap <= 0 OR cap > 1000000 THEN
    RAISE EXCEPTION 'Backlog cap must be between 1 and 1000000';
  END IF;
  RETURN least(greatest(
    (SELECT coalesce(max(id) - min(id) + 1, 0) FROM public.case_law_population_deltas),
    (SELECT coalesce(max(id) - min(id) + 1, 0) FROM public.case_law_calendar_deltas)
  ), cap)::integer;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_population_maintenance_backlog(integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.case_law_population_maintenance_backlog(integer) TO stella_ingestion;
