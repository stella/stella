SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

ALTER TABLE "case_law_reread_items"
  ADD COLUMN "prior_text_s3_key" text,
  ADD COLUMN "prior_normalized_s3_key" text,
  ADD COLUMN "prior_ast_s3_key" text,
  ADD CONSTRAINT "case_law_reread_items_prior_keys_match_state"
    CHECK (
      ("prior_state" IS NULL) = (
        "prior_text_s3_key" IS NULL
        AND "prior_normalized_s3_key" IS NULL
        AND "prior_ast_s3_key" IS NULL
      )
    ) NOT VALID;--> statement-breakpoint

-- squawk-ignore require-concurrent-index-creation -- newly created empty table case_law_reread_items; transactional migration bounded by 2s lock_timeout
CREATE INDEX "case_law_reread_items_prior_text_pack_idx"
  ON "case_law_reread_items" USING btree (
    (substring("prior_text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'))
  )
  WHERE (substring("prior_text_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL);--> statement-breakpoint

-- squawk-ignore require-concurrent-index-creation -- newly created empty table case_law_reread_items; transactional migration bounded by 2s lock_timeout
CREATE INDEX "case_law_reread_items_prior_normalized_pack_idx"
  ON "case_law_reread_items" USING btree (
    (substring("prior_normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'))
  )
  WHERE (substring("prior_normalized_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL);--> statement-breakpoint

-- squawk-ignore require-concurrent-index-creation -- newly created empty table case_law_reread_items; transactional migration bounded by 2s lock_timeout
CREATE INDEX "case_law_reread_items_prior_ast_pack_idx"
  ON "case_law_reread_items" USING btree (
    (substring("prior_ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'))
  )
  WHERE (substring("prior_ast_s3_key" from '^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$') IS NOT NULL);--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.guard_sealed_case_law_reread_item()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  run_sealed_at timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pending' THEN
      RAISE EXCEPTION 'Cannot insert a case-law reread item with state %; must start pending', NEW.state
        USING ERRCODE = '23514';
    END IF;
    IF NEW.prior_state IS NOT NULL
      OR NEW.prior_text_s3_key IS NOT NULL
      OR NEW.prior_normalized_s3_key IS NOT NULL
      OR NEW.prior_ast_s3_key IS NOT NULL
    THEN
      RAISE EXCEPTION 'Cannot insert a case-law reread item with prior_state'
        USING ERRCODE = '23514';
    END IF;
    SELECT r.sealed_at INTO run_sealed_at
    FROM public.case_law_reread_runs AS r
    WHERE r.id = NEW.run_id
    FOR SHARE;
    IF run_sealed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot insert items into a sealed case-law reread run'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id
      OR NEW.seq IS DISTINCT FROM OLD.seq
      OR NEW.decision_id IS DISTINCT FROM OLD.decision_id
    THEN
      RAISE EXCEPTION 'Cannot alter run_id, seq, or decision_id of a case-law reread item'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state <> 'pending' THEN
      IF NEW.state IS DISTINCT FROM OLD.state
        OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
        OR NEW.refusal_reason IS DISTINCT FROM OLD.refusal_reason
      THEN
        RAISE EXCEPTION 'Cannot transition finished case-law reread item from % to %', OLD.state, NEW.state
          USING ERRCODE = '23514';
      END IF;
    END IF;

    IF OLD.prior_cleared_at IS NOT NULL THEN
      IF NEW.prior_state IS NOT NULL
        OR NEW.prior_text_s3_key IS NOT NULL
        OR NEW.prior_normalized_s3_key IS NOT NULL
        OR NEW.prior_ast_s3_key IS NOT NULL
        OR NEW.prior_cleared_at IS DISTINCT FROM OLD.prior_cleared_at
        OR NEW.prior_clear_reason IS DISTINCT FROM OLD.prior_clear_reason
      THEN
        RAISE EXCEPTION 'Cannot restore or alter a cleared prior_state on a case-law reread item'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM public.case_law_reread_runs AS r
      WHERE r.id = OLD.run_id
    ) THEN
      RAISE EXCEPTION 'Cannot delete individual items from a case-law reread run; delete the whole run as owner'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  RETURN NULL;
END
$function$;--> statement-breakpoint

-- stella-migration-safety: reviewed drop-object - recreates the prior_state BEFORE INSERT trigger in the same transaction with expanded WHEN clause on empty case_law_reread_items; rolled back atomically if the migration fails
DROP TRIGGER IF EXISTS case_law_reread_items_prior_state_insert_guard ON public.case_law_reread_items;--> statement-breakpoint
CREATE TRIGGER case_law_reread_items_prior_state_insert_guard
BEFORE INSERT ON public.case_law_reread_items
FOR EACH ROW
WHEN (
  NEW.prior_state IS NOT NULL
  OR NEW.prior_text_s3_key IS NOT NULL
  OR NEW.prior_normalized_s3_key IS NOT NULL
  OR NEW.prior_ast_s3_key IS NOT NULL
)
EXECUTE FUNCTION public.guard_case_law_reread_item_prior_state();--> statement-breakpoint

-- stella-migration-safety: reviewed drop-object - recreates the prior_state BEFORE UPDATE trigger in the same transaction with expanded WHEN clause on empty case_law_reread_items; rolled back atomically if the migration fails
DROP TRIGGER IF EXISTS case_law_reread_items_prior_state_update_guard ON public.case_law_reread_items;--> statement-breakpoint
CREATE TRIGGER case_law_reread_items_prior_state_update_guard
BEFORE UPDATE ON public.case_law_reread_items
FOR EACH ROW
WHEN (
  (OLD.prior_state IS NULL AND NEW.prior_state IS NOT NULL)
  OR (OLD.prior_text_s3_key IS NULL AND NEW.prior_text_s3_key IS NOT NULL)
  OR (OLD.prior_normalized_s3_key IS NULL AND NEW.prior_normalized_s3_key IS NOT NULL)
  OR (OLD.prior_ast_s3_key IS NULL AND NEW.prior_ast_s3_key IS NOT NULL)
)
EXECUTE FUNCTION public.guard_case_law_reread_item_prior_state();--> statement-breakpoint

-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked in 20261226115806; clears prior_state and prior_*_s3_key atomically on decision mark/delete
CREATE OR REPLACE FUNCTION public.clear_case_law_reread_prior_on_decision_mark()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  target_id uuid;
  clear_reason varchar(16);
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_id := OLD.id;
    clear_reason := 'missing';
  ELSE
    target_id := NEW.id;
    IF NEW.redacted_at IS NOT NULL THEN
      clear_reason := 'erased';
    ELSIF NEW.text_withdrawn_at IS NOT NULL THEN
      clear_reason := 'withdrawn';
    ELSE
      clear_reason := 'retired';
    END IF;
  END IF;

  UPDATE public.case_law_reread_items AS target
  SET
    prior_state = NULL,
    prior_text_s3_key = NULL,
    prior_normalized_s3_key = NULL,
    prior_ast_s3_key = NULL,
    prior_expires_at = NULL,
    prior_cleared_at = now(),
    prior_clear_reason = clear_reason
  FROM (
    SELECT i.run_id, i.seq
    FROM public.case_law_reread_items AS i
    WHERE i.decision_id = target_id
      AND i.prior_state IS NOT NULL
    ORDER BY i.run_id, i.seq
    FOR UPDATE
  ) AS locked
  WHERE target.run_id = locked.run_id
    AND target.seq = locked.seq
    AND target.prior_state IS NOT NULL;

  RETURN NULL;
END
$function$;
