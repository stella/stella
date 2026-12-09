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
    AND (
      -- The alias triggers only set a missing mark or clear one.
      (OLD.retired_at IS NOT NULL AND NEW.retired_at IS NOT NULL)
      OR (NEW.retired_at IS NOT NULL) <> EXISTS (
        SELECT 1 FROM public.case_law_decision_aliases WHERE retired_decision_id = NEW.id
      )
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
  EXECUTE FUNCTION public.case_law_decision_retired_at_guard();--> statement-breakpoint

-- Trigger functions run without EXECUTE; nobody calls them directly.
REVOKE ALL ON FUNCTION public.case_law_decision_alias_retire() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_decision_alias_unretire() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.case_law_decision_retired_at_guard() FROM PUBLIC;--> statement-breakpoint

-- A security definer that removes an alias now reaches the decision's update
-- triggers, which run under its pinned search path: their calls name the
-- schema. The bodies are otherwise unchanged.
CREATE OR REPLACE FUNCTION public.invalidate_case_law_parsed_source()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(
    OLD."source_id",
    OLD."case_number",
    OLD."slug",
    OLD."case_number_type",
    OLD."source_document_id",
    OLD."ecli",
    OLD."court",
    OLD."court_id",
    OLD."country",
    OLD."language",
    OLD."sheet_number",
    OLD."language_group_key",
    OLD."decision_date",
    OLD."decision_type",
    OLD."extraction_warnings",
    OLD."source_url",
    OLD."document_url",
    OLD."metadata",
    OLD."citation_key",
    OLD."docket_family_key",
    OLD."parser_version",
    OLD."source_raw",
    OLD."source_raw_s3_key",
    OLD."source_raw_content_type",
    OLD."source_hash",
    OLD."source_hash_version",
    OLD."redacted_at"
  ) IS DISTINCT FROM ROW(
    NEW."source_id",
    NEW."case_number",
    NEW."slug",
    NEW."case_number_type",
    NEW."source_document_id",
    NEW."ecli",
    NEW."court",
    NEW."court_id",
    NEW."country",
    NEW."language",
    NEW."sheet_number",
    NEW."language_group_key",
    NEW."decision_date",
    NEW."decision_type",
    NEW."extraction_warnings",
    NEW."source_url",
    NEW."document_url",
    NEW."metadata",
    NEW."citation_key",
    NEW."docket_family_key",
    NEW."parser_version",
    NEW."source_raw",
    NEW."source_raw_s3_key",
    NEW."source_raw_content_type",
    NEW."source_hash",
    NEW."source_hash_version",
    NEW."redacted_at"
  ) OR (
    ROW(
      OLD."fulltext",
      OLD."sections",
      OLD."document_ast",
      OLD."content_hash",
      OLD."text_s3_key",
      OLD."normalized_s3_key",
      OLD."ast_s3_key"
    ) IS DISTINCT FROM ROW(
      NEW."fulltext",
      NEW."sections",
      NEW."document_ast",
      NEW."content_hash",
      NEW."text_s3_key",
      NEW."normalized_s3_key",
      NEW."ast_s3_key"
    )
    AND NOT public.case_law_payload_storage_move(
      OLD."content_hash",
      NEW."content_hash",
      (NEW."fulltext" IS NULL OR NEW."fulltext" IS NOT DISTINCT FROM OLD."fulltext")
        AND (NEW."sections" IS NULL OR NEW."sections" IS NOT DISTINCT FROM OLD."sections")
        AND (NEW."document_ast" IS NULL OR NEW."document_ast" IS NOT DISTINCT FROM OLD."document_ast")
    )
  ) THEN
    NEW.parsed_source_hash := NULL;
    NEW.parsed_source_hash_version := NULL;
    NEW.parsed_source_raw_s3_key := NULL;
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.derive_case_law_parsed_input_state()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.parsed_input_state := public.case_law_parsed_input_state(
    NEW.source_hash,
    NEW.source_hash_version,
    NEW.source_raw_s3_key,
    NEW.parsed_source_hash,
    NEW.parsed_source_hash_version,
    NEW.parsed_source_raw_s3_key
  );
  RETURN NEW;
END
$function$;--> statement-breakpoint

-- No decision is retired yet: an alias that already names a stored decision
-- would need an online repair to set its mark first, so stop here.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.case_law_decision_aliases AS alias
    JOIN public.case_law_decisions AS decision ON decision.id = alias.retired_decision_id
  ) THEN
    RAISE EXCEPTION 'A decision alias names a stored decision; mark it retired through an online repair first';
  END IF;
END;
$$;
