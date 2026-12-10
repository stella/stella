-- requires: 20261003123000_case_law_decision_aliases
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The retired-UUID guard (advisory key 732104, 1) orders alias changes against
-- decision UUID creation. Alias writes take it exclusive once per statement
-- (case_law_decision_alias_lock); a decision insert or id change now takes it
-- shared once per statement instead of exclusive once per row. Decision
-- writers no longer wait on each other here, while an alias write still waits
-- for every uncommitted decision insert and holds back every later one, so a
-- stale insert sees the alias that retired its UUID.
CREATE FUNCTION public.case_law_decision_uuid_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(732104, 1);
  RETURN NULL;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_decision_uuid_guard() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER case_law_decision_uuid_guard
  BEFORE INSERT OR UPDATE OF id ON "case_law_decisions"
  FOR EACH STATEMENT EXECUTE FUNCTION public.case_law_decision_uuid_guard();--> statement-breakpoint

-- The row check reads the aliases after the statement trigger took the guard;
-- each query in this volatile function reads a fresh snapshot.
CREATE OR REPLACE FUNCTION public.case_law_decision_reject_retired_uuid() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.case_law_decision_aliases WHERE retired_decision_id = NEW.id) THEN
    RAISE EXCEPTION 'Decision UUID is retired' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
