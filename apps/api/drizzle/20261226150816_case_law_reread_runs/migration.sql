SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Fixed-list case-law re-read runs and their sealed items.
CREATE TABLE "case_law_reread_runs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "source_id" uuid NOT NULL REFERENCES "case_law_sources"("id") ON DELETE RESTRICT,
  "stop_after" integer,
  "status" varchar(16) DEFAULT 'active' NOT NULL,
  "listed_count" integer NOT NULL,
  "sealed_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_reread_runs_status_values"
    CHECK ("status" IN ('active', 'paused', 'completed')),
  CONSTRAINT "case_law_reread_runs_stop_after_positive"
    CHECK ("stop_after" IS NULL OR "stop_after" > 0),
  CONSTRAINT "case_law_reread_runs_listed_count_nonnegative"
    CHECK ("listed_count" >= 0)
);--> statement-breakpoint
CREATE INDEX "case_law_reread_runs_source_idx"
  ON "case_law_reread_runs" ("source_id", "created_at");--> statement-breakpoint

-- Listed decisions in a sealed re-read run. Intentionally carries no foreign
-- key to case_law_decisions so the audit entry outlives a deleted decision.
CREATE TABLE "case_law_reread_items" (
  "run_id" uuid NOT NULL REFERENCES "case_law_reread_runs"("id") ON DELETE CASCADE,
  "seq" integer NOT NULL,
  "decision_id" uuid NOT NULL,
  "state" varchar(16) DEFAULT 'pending' NOT NULL,
  "refusal_reason" varchar(64),
  "lease_until" timestamptz,
  "prior_state" jsonb,
  "prior_expires_at" timestamptz,
  "prior_cleared_at" timestamptz,
  "prior_clear_reason" varchar(16),
  "completed_at" timestamptz,
  CONSTRAINT "case_law_reread_items_pk" PRIMARY KEY ("run_id", "seq"),
  CONSTRAINT "case_law_reread_items_seq_positive" CHECK ("seq" > 0),
  CONSTRAINT "case_law_reread_items_state_values"
    CHECK ("state" IN ('pending', 'done', 'unchanged', 'refused', 'moved')),
  CONSTRAINT "case_law_reread_items_refusal_reason_matches_state"
    CHECK (("state" = 'refused') = ("refusal_reason" IS NOT NULL)),
  CONSTRAINT "case_law_reread_items_lease_only_while_pending"
    CHECK ("lease_until" IS NULL OR "state" = 'pending'),
  CONSTRAINT "case_law_reread_items_completed_at_matches_state"
    CHECK (("state" = 'pending') = ("completed_at" IS NULL)),
  CONSTRAINT "case_law_reread_items_prior_expires_matches_state"
    CHECK (("prior_state" IS NULL) = ("prior_expires_at" IS NULL)),
  CONSTRAINT "case_law_reread_items_prior_clear_whole"
    CHECK (("prior_cleared_at" IS NULL) = ("prior_clear_reason" IS NULL)),
  CONSTRAINT "case_law_reread_items_prior_not_both_present_and_cleared"
    CHECK ("prior_state" IS NULL OR "prior_cleared_at" IS NULL),
  CONSTRAINT "case_law_reread_items_prior_clear_reason_values"
    CHECK ("prior_clear_reason" IS NULL OR "prior_clear_reason" IN ('erased', 'withdrawn', 'retired', 'missing', 'expired'))
);--> statement-breakpoint
CREATE UNIQUE INDEX "case_law_reread_items_run_decision_uidx"
  ON "case_law_reread_items" ("run_id", "decision_id");--> statement-breakpoint
CREATE INDEX "case_law_reread_items_pending_idx"
  ON "case_law_reread_items" ("run_id", "seq")
  WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "case_law_reread_items_prior_decision_idx"
  ON "case_law_reread_items" ("decision_id")
  WHERE "prior_state" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "case_law_reread_items_prior_expires_idx"
  ON "case_law_reread_items" ("prior_expires_at", "run_id", "seq")
  WHERE "prior_state" IS NOT NULL;--> statement-breakpoint

-- Prior-row addresses are internal ingestion state: no request role reads them.
-- stella_ingestion may create, seal, and update runs and items, but may not
-- delete them; only the owner role removes a whole run (cascading its items).
ALTER TABLE "case_law_reread_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_reread_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_reread_runs_owner" ON "case_law_reread_runs"
  AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_reread_runs'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_reread_runs'::regclass));--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_reread_runs"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_reread_runs" FROM stella;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_reread_runs" FROM stella_ingestion;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE
  ON TABLE "case_law_reread_runs" TO stella_ingestion;--> statement-breakpoint

ALTER TABLE "case_law_reread_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_reread_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_reread_items_owner" ON "case_law_reread_items"
  AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_reread_items'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_reread_items'::regclass));--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_reread_items"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_reread_items" FROM stella;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_reread_items" FROM stella_ingestion;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE
  ON TABLE "case_law_reread_items" TO stella_ingestion;--> statement-breakpoint

-- Guard run creation, sealing, and completion invariants:
-- 1. INSERT must start unsealed with status 'active'.
-- 2. Sealing requires 'read committed' isolation so count(*) sees every
--    committed concurrent insert after FOR SHARE, and requires exact listed_count.
-- 3. Once sealed, sealed_at, source_id, and listed_count are immutable.
-- 4. A run cannot transition to 'completed' while unsealed or with pending items.
CREATE FUNCTION public.guard_sealed_case_law_reread_run()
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
      OR NEW.listed_count IS DISTINCT FROM OLD.listed_count
    THEN
      RAISE EXCEPTION 'Cannot unseal or alter immutable metadata of a sealed case-law reread run'
        USING ERRCODE = '23514';
    END IF;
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
REVOKE ALL ON FUNCTION public.guard_sealed_case_law_reread_run() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_reread_runs_seal_guard
BEFORE INSERT OR UPDATE ON public.case_law_reread_runs
FOR EACH ROW
EXECUTE FUNCTION public.guard_sealed_case_law_reread_run();--> statement-breakpoint

-- Guard item sealing, identity, terminal-state monotonicity, and whole-run
-- deletion:
-- 1. INSERT locks the owning run row FOR SHARE so sealing and concurrent
--    inserts serialize cleanly in both commit orders.
-- 2. UPDATE forbids altering run_id, seq, or decision_id, forbids leaving any
--    terminal state (done, unchanged, refused, moved), and forbids restoring
--    prior_state once cleared.
-- 3. DELETE rejects individual item removal while the owning run exists; whole
--    run deletion by the owner role removes the parent row first so ON DELETE
--    CASCADE succeeds.
CREATE FUNCTION public.guard_sealed_case_law_reread_item()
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
    IF NEW.prior_state IS NOT NULL THEN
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
REVOKE ALL ON FUNCTION public.guard_sealed_case_law_reread_item() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_reread_items_seal_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.case_law_reread_items
FOR EACH ROW
EXECUTE FUNCTION public.guard_sealed_case_law_reread_item();--> statement-breakpoint

-- Refuse storing prior_state when the owning decision is missing (or hidden by
-- RLS) or already marked redacted, withdrawn, or retired. Locks the decision
-- row FOR SHARE so a concurrent erasure/withdrawal/retirement serializes
-- cleanly with snapshot writes in both orders (writer lock order stays
-- decision first, then item).
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only reads case_law_decisions FOR SHARE to enforce the prior_state mark invariant
CREATE FUNCTION public.guard_case_law_reread_item_prior_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  decision_row record;
BEGIN
  SELECT d.redacted_at, d.text_withdrawn_at, d.retired_at
  INTO decision_row
  FROM public.case_law_decisions AS d
  WHERE d.id = NEW.decision_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cannot store prior_state for missing or invisible case-law decision %', NEW.decision_id
      USING ERRCODE = '23514';
  END IF;

  IF decision_row.redacted_at IS NOT NULL
    OR decision_row.text_withdrawn_at IS NOT NULL
    OR decision_row.retired_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'Cannot store prior_state for marked case-law decision %', NEW.decision_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.guard_case_law_reread_item_prior_state() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_reread_items_prior_state_insert_guard
BEFORE INSERT ON public.case_law_reread_items
FOR EACH ROW
WHEN (NEW.prior_state IS NOT NULL)
EXECUTE FUNCTION public.guard_case_law_reread_item_prior_state();--> statement-breakpoint

CREATE TRIGGER case_law_reread_items_prior_state_update_guard
BEFORE UPDATE ON public.case_law_reread_items
FOR EACH ROW
WHEN (OLD.prior_state IS NULL AND NEW.prior_state IS NOT NULL)
EXECUTE FUNCTION public.guard_case_law_reread_item_prior_state();--> statement-breakpoint

-- Atomically clear kept prior_state snapshots whenever a decision is marked
-- redacted, withdrawn, retired (including via alias trigger or direct SQL), or
-- deleted. Fires only on mark transitions or deletes; normal ingestion writes
-- never invoke this function.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only clears prior_state on case_law_reread_items for the affected decision
CREATE FUNCTION public.clear_case_law_reread_prior_on_decision_mark()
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

  -- Lock matching items in deterministic (run_id, seq) order so concurrent
  -- decision marks and handler hooks never deadlock across multiple runs.
  UPDATE public.case_law_reread_items AS target
  SET
    prior_state = NULL,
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
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clear_case_law_reread_prior_on_decision_mark() FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER case_law_decisions_clear_reread_prior_update
AFTER UPDATE ON public.case_law_decisions
FOR EACH ROW
WHEN (
  (OLD.redacted_at IS NULL AND NEW.redacted_at IS NOT NULL)
  OR (OLD.text_withdrawn_at IS NULL AND NEW.text_withdrawn_at IS NOT NULL)
  OR (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL)
)
EXECUTE FUNCTION public.clear_case_law_reread_prior_on_decision_mark();--> statement-breakpoint

CREATE TRIGGER case_law_decisions_clear_reread_prior_delete
AFTER DELETE ON public.case_law_decisions
FOR EACH ROW
EXECUTE FUNCTION public.clear_case_law_reread_prior_on_decision_mark();
