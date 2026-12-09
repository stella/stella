SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

-- When a decision was retired into a canonical copy through a decision alias.
-- Nullable with no default: the column is added to the catalogue only, no
-- stored row is rewritten. It is not indexed, so the alias write that sets it
-- stays a HOT update.
ALTER TABLE "case_law_decisions"
  ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint

-- Alias retirement: registering an alias retires its decision, removing the
-- alias brings it back. Alias identity is immutable, so no UPDATE case.
CREATE FUNCTION public.case_law_decision_alias_retire() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.case_law_decisions SET retired_at = now()
    WHERE id = NEW.retired_decision_id AND retired_at IS NULL;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER case_law_decision_alias_retire
  AFTER INSERT ON "case_law_decision_aliases"
  FOR EACH ROW EXECUTE FUNCTION public.case_law_decision_alias_retire();--> statement-breakpoint

CREATE FUNCTION public.case_law_decision_alias_unretire() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.case_law_decisions SET retired_at = NULL
    WHERE id = OLD.retired_decision_id AND retired_at IS NOT NULL;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER case_law_decision_alias_unretire
  AFTER DELETE ON "case_law_decision_aliases"
  FOR EACH ROW EXECUTE FUNCTION public.case_law_decision_alias_unretire();--> statement-breakpoint

-- Only the alias triggers move retired_at: a decision is retired exactly
-- while an alias names it.
CREATE FUNCTION public.case_law_decision_retired_at_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only a decision alias retires a decision' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.retired_at IS DISTINCT FROM OLD.retired_at
    AND (NEW.retired_at IS NOT NULL) <> EXISTS (
      SELECT 1 FROM public.case_law_decision_aliases WHERE retired_decision_id = NEW.id
    )
  THEN
    RAISE EXCEPTION 'Only a decision alias retires a decision' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER case_law_decisions_retired_at_guard_insert
  BEFORE INSERT ON "case_law_decisions"
  FOR EACH ROW
  WHEN (NEW.retired_at IS NOT NULL)
  EXECUTE FUNCTION public.case_law_decision_retired_at_guard();--> statement-breakpoint
CREATE TRIGGER case_law_decisions_retired_at_guard_update
  BEFORE UPDATE OF retired_at ON "case_law_decisions"
  FOR EACH ROW
  WHEN (OLD.retired_at IS DISTINCT FROM NEW.retired_at)
  EXECUTE FUNCTION public.case_law_decision_retired_at_guard();
