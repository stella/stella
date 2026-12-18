-- requires: 20261022120000_refuse_chained_decision_aliases
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Which kind of pair an alias joins. Every alias recorded so far folds a
-- collection part into its host; the default records that for them, and is
-- dropped at once so that every later alias states its own kind.
ALTER TABLE case_law_decision_aliases
 ADD COLUMN pair_kind text NOT NULL DEFAULT 'collection-part'
 CONSTRAINT case_law_decision_aliases_pair_kind_check CHECK (pair_kind IN ('republished', 'collection-part'));--> statement-breakpoint
-- An alias writer that names no kind is refused by design: none may record one.
-- squawk-ignore ban-drop-default
ALTER TABLE case_law_decision_aliases ALTER COLUMN pair_kind DROP DEFAULT;--> statement-breakpoint

-- An alias keeps the kind it was recorded with, like its other identity columns.
CREATE OR REPLACE FUNCTION public.case_law_decision_alias_validate() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  retired_source uuid;
  canonical_source uuid;
BEGIN
  IF NEW.retired_decision_id = NEW.canonical_decision_id THEN
    RAISE EXCEPTION 'Decision alias cycle' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.case_law_decision_aliases
    WHERE retired_decision_id = NEW.canonical_decision_id
  ) THEN
    RAISE EXCEPTION 'Decision alias target is retired' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.retired_decision_id <> OLD.retired_decision_id OR
    NEW.canonical_decision_id <> OLD.canonical_decision_id OR
    NEW.created_at <> OLD.created_at OR
    NEW.pair_kind <> OLD.pair_kind
  ) THEN
    RAISE EXCEPTION 'Decision alias identity is immutable' USING ERRCODE = '23514';
  END IF;
  SELECT source_id INTO canonical_source FROM public.case_law_decisions
    WHERE id = NEW.canonical_decision_id FOR KEY SHARE;
  IF canonical_source IS NULL THEN
    RAISE EXCEPTION 'Decision alias target is not live' USING ERRCODE = '23503';
  END IF;
  SELECT source_id INTO retired_source FROM public.case_law_decisions
    WHERE id = NEW.retired_decision_id FOR KEY SHARE;
  IF TG_OP = 'INSERT' AND retired_source IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.case_law_decision_aliases WHERE retired_decision_id = NEW.retired_decision_id
  ) THEN
    RAISE EXCEPTION 'Register decision alias before retirement' USING ERRCODE = '23503';
  END IF;
  IF retired_source IS NOT NULL AND retired_source <> canonical_source AND NOT EXISTS (
    SELECT 1 FROM public.case_law_decision_source_identities
     WHERE source_id = retired_source
       AND decision_id = NEW.canonical_decision_id
  ) THEN
    RAISE EXCEPTION 'Decision alias crosses publisher sources' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
