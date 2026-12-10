-- requires: 20261210203720_case_law_visibility_revision
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE FUNCTION public.bump_case_law_visibility_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  transaction_id text := pg_current_xact_id()::text;
BEGIN
  IF current_setting('stella.case_law_visibility_revision_xid', true) = transaction_id THEN
    RETURN NULL;
  END IF;

  UPDATE public.case_law_visibility_revision
    SET revision = revision + 1
    WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Missing case-law visibility revision';
  END IF;
  -- The local setting rolls back with the update at a savepoint. Matching
  -- the full transaction ID also makes any prior session setting inert.
  PERFORM set_config('stella.case_law_visibility_revision_xid', transaction_id, true);
  RETURN NULL;
END
$function$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public.bump_case_law_visibility_revision() FROM PUBLIC;--> statement-breakpoint

-- Only qualifying rows queue work. The deferred trigger takes the shared
-- revision row once, after the writer has finished taking its decision and
-- projection locks, including the legacy BEFORE-row redaction fence.
CREATE CONSTRAINT TRIGGER "case_law_visibility_revision_update"
AFTER UPDATE ON public.case_law_decisions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (
  ((OLD.redacted_at IS NULL) IS DISTINCT FROM (NEW.redacted_at IS NULL))
  OR ((OLD.text_withdrawn_at IS NULL) IS DISTINCT FROM (NEW.text_withdrawn_at IS NULL))
  OR (
    OLD.redacted_at IS NULL AND OLD.text_withdrawn_at IS NULL
    AND (
      OLD.content_hash IS NOT NULL
      OR OLD.text_s3_key IS NOT NULL OR OLD.normalized_s3_key IS NOT NULL OR OLD.ast_s3_key IS NOT NULL
      OR OLD.fulltext IS NOT NULL OR OLD.sections IS NOT NULL OR OLD.document_ast IS NOT NULL
    )
    AND NEW.content_hash IS NULL
    AND NEW.text_s3_key IS NULL AND NEW.normalized_s3_key IS NULL AND NEW.ast_s3_key IS NULL
    AND NEW.fulltext IS NULL AND NEW.sections IS NULL AND NEW.document_ast IS NULL
  )
)
EXECUTE FUNCTION public.bump_case_law_visibility_revision();--> statement-breakpoint

CREATE CONSTRAINT TRIGGER "case_law_visibility_revision_delete"
AFTER DELETE ON public.case_law_decisions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.bump_case_law_visibility_revision();
