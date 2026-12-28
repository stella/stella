SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

-- Both tables are empty: no released code writes them before the runner ships.
-- A row would fail this statement, not receive a made-up value.
-- stella-migration-safety: reviewed drop-constraint - widen the status check atomically before the first run
ALTER TABLE "case_law_reread_runs"
  DROP CONSTRAINT "case_law_reread_runs_status_values",
  -- squawk-ignore adding-required-field
  ADD COLUMN parser_version integer NOT NULL,
  ADD COLUMN settled_count integer NOT NULL DEFAULT 0,
  ADD COLUMN technical_streak integer NOT NULL DEFAULT 0,
  ADD COLUMN stop_reason text,
  ADD CONSTRAINT "case_law_reread_runs_status_values"
    CHECK ("status" IN ('active', 'paused', 'completed', 'stopped')
      AND ("status" = 'stopped') = ("stop_reason" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "case_law_reread_items"
  -- squawk-ignore adding-required-field
  ADD COLUMN input_digest text NOT NULL,
  -- squawk-ignore adding-required-field
  ADD COLUMN output_digest text NOT NULL,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN settle_no integer;--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.guard_sealed_case_law_reread_run()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  actual_count integer;
  isolation_level text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot insert an already-sealed case-law reread run'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'Cannot insert a case-law reread run with status %; must start active', NEW.status
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.sealed_at IS NULL AND NEW.sealed_at IS NOT NULL THEN
    isolation_level := current_setting('transaction_isolation');
    IF isolation_level <> 'read committed' THEN
      RAISE EXCEPTION 'Cannot seal case-law reread run under % isolation; requires read committed', isolation_level
        USING ERRCODE = '23514';
    END IF;
    SELECT count(*)::integer INTO actual_count
    FROM public.case_law_reread_items AS i
    WHERE i.run_id = NEW.id;
    IF actual_count <> NEW.listed_count THEN
      RAISE EXCEPTION 'Cannot seal case-law reread run: item count (%) does not match listed_count (%)', actual_count, NEW.listed_count
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.sealed_at IS NOT NULL THEN
    IF NEW.sealed_at IS DISTINCT FROM OLD.sealed_at
      OR NEW.source_id IS DISTINCT FROM OLD.source_id
      OR NEW.stop_after IS DISTINCT FROM OLD.stop_after
      OR NEW.parser_version IS DISTINCT FROM OLD.parser_version
      OR NEW.listed_count IS DISTINCT FROM OLD.listed_count
    THEN
      RAISE EXCEPTION 'Cannot unseal or alter immutable metadata of a sealed case-law reread run'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.status = 'stopped' AND ROW(NEW.status, NEW.stop_reason)
      IS DISTINCT FROM ROW(OLD.status, OLD.stop_reason) THEN
    RAISE EXCEPTION 'Invalid reread stop' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    IF NEW.sealed_at IS NULL THEN
      RAISE EXCEPTION 'Cannot complete an unsealed case-law reread run'
        USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.case_law_reread_items AS i
      WHERE i.run_id = NEW.id AND i.state = 'pending'
    ) THEN
      RAISE EXCEPTION 'Cannot complete case-law reread run while items are still pending'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END
$function$;--> statement-breakpoint

CREATE FUNCTION public.guard_case_law_reread_digests()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
  IF ROW(NEW.input_digest, NEW.output_digest) IS DISTINCT FROM ROW(OLD.input_digest, OLD.output_digest)
    OR (OLD.settle_no IS NOT NULL AND NEW.settle_no IS DISTINCT FROM OLD.settle_no) THEN
    RAISE EXCEPTION 'Immutable reread item' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.guard_case_law_reread_digests() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER case_law_reread_items_digest_guard BEFORE UPDATE ON public.case_law_reread_items
FOR EACH ROW EXECUTE FUNCTION public.guard_case_law_reread_digests();
