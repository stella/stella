SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Erased decisions keep their redacted_at mark and accept no new payload,
-- hash, or object address. Clearing existing pointers to NULL remains allowed
-- so the post-deletion cleanup transaction can finish.
CREATE FUNCTION public.guard_erased_case_law_decision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF NEW.redacted_at IS NULL THEN
    RAISE EXCEPTION 'Cannot clear redacted_at on an erased case-law decision'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.fulltext IS NOT NULL AND NEW.fulltext IS DISTINCT FROM OLD.fulltext)
    OR (NEW.sections IS NOT NULL AND NEW.sections IS DISTINCT FROM OLD.sections)
    OR (NEW.document_ast IS NOT NULL AND NEW.document_ast IS DISTINCT FROM OLD.document_ast)
    OR (NEW.content_hash IS NOT NULL AND NEW.content_hash IS DISTINCT FROM OLD.content_hash)
    OR (NEW.source_raw IS NOT NULL AND NEW.source_raw IS DISTINCT FROM OLD.source_raw)
    OR (NEW.text_s3_key IS NOT NULL AND NEW.text_s3_key IS DISTINCT FROM OLD.text_s3_key)
    OR (NEW.normalized_s3_key IS NOT NULL AND NEW.normalized_s3_key IS DISTINCT FROM OLD.normalized_s3_key)
    OR (NEW.ast_s3_key IS NOT NULL AND NEW.ast_s3_key IS DISTINCT FROM OLD.ast_s3_key)
    OR (NEW.source_raw_s3_key IS NOT NULL AND NEW.source_raw_s3_key IS DISTINCT FROM OLD.source_raw_s3_key)
    OR (NEW.parsed_source_raw_s3_key IS NOT NULL AND NEW.parsed_source_raw_s3_key IS DISTINCT FROM OLD.parsed_source_raw_s3_key)
  THEN
    RAISE EXCEPTION 'Cannot write payload or object addresses onto an erased case-law decision'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$function$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public.guard_erased_case_law_decision() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_decisions_erased_row_guard
BEFORE UPDATE ON public.case_law_decisions
FOR EACH ROW
WHEN (OLD.redacted_at IS NOT NULL)
EXECUTE FUNCTION public.guard_erased_case_law_decision();--> statement-breakpoint

-- Withdrawn decisions accept no new corpus object addresses while the
-- withdrawal mark stays set. Clearing addresses to NULL remains allowed for
-- withdrawal emptying, and updates that clear text_withdrawn_at bypass this
-- trigger via its WHEN clause.
CREATE FUNCTION public.guard_withdrawn_case_law_decision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF (NEW.text_s3_key IS NOT NULL AND NEW.text_s3_key IS DISTINCT FROM OLD.text_s3_key)
    OR (NEW.normalized_s3_key IS NOT NULL AND NEW.normalized_s3_key IS DISTINCT FROM OLD.normalized_s3_key)
    OR (NEW.ast_s3_key IS NOT NULL AND NEW.ast_s3_key IS DISTINCT FROM OLD.ast_s3_key)
  THEN
    RAISE EXCEPTION 'Cannot write corpus object addresses onto a withdrawn case-law decision'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$function$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public.guard_withdrawn_case_law_decision() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_decisions_withdrawn_row_guard
BEFORE UPDATE ON public.case_law_decisions
FOR EACH ROW
WHEN (OLD.text_withdrawn_at IS NOT NULL AND NEW.text_withdrawn_at IS NOT NULL)
EXECUTE FUNCTION public.guard_withdrawn_case_law_decision();
