-- requires: 20261209093214_library_usage_all_time
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- Two new, empty tables; nothing in an existing table changes.

-- One row per projection input change of a decision, appended only by the
-- owner-run trigger on case_law_decisions in the writing transaction, with
-- that transaction's id. Readers page by xid below
-- pg_snapshot_xmin(pg_current_snapshot()), never by seq: an identity value is
-- drawn before commit, so a slower transaction can commit a lower seq after a
-- reader passed it. seq only orders the rows of one transaction. The prune
-- deletes rows below the routes' proved horizon in bounded keyset pages.
CREATE TABLE "corpus_change_log" (
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "xid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
  "decision_id" uuid NOT NULL,
  "family" text NOT NULL,
  "epoch" bigint NOT NULL,
  "op" text NOT NULL,
  CONSTRAINT "corpus_change_log_pkey" PRIMARY KEY ("xid", "seq"),
  CONSTRAINT "corpus_change_log_family_values" CHECK ("family" IN ('case_law', 'legislation')),
  CONSTRAINT "corpus_change_log_op_values" CHECK ("op" IN ('upsert', 'erase', 'scrub')),
  CONSTRAINT "corpus_change_log_epoch_nonnegative" CHECK ("epoch" >= 0)
);--> statement-breakpoint
ALTER TABLE "corpus_change_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_change_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- FORCE RLS also binds the owner-run trigger that appends, so the owner gets
-- its own policy; grants decide what every other role may do.
CREATE POLICY "corpus_change_log_owner_access"
  ON "corpus_change_log" AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_change_log'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_change_log'::regclass));--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access"
  ON "corpus_change_log" AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
-- Readers and the prune only: no application role may append, and request
-- code never reads the log.
REVOKE ALL PRIVILEGES ON TABLE "corpus_change_log" FROM stella;--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "corpus_change_log" TO stella_ingestion;--> statement-breakpoint

-- How far each serving route of a generation has proved the change log.
-- proved_xid is exclusive: every change with a smaller xid is proved. A route
-- starts unproved (the insert guard below refuses anything else) and commits
-- before its build takes its snapshot; only then does the build set
-- proved_xid = pg_snapshot_xmin of that snapshot. A prune that starts after
-- the route commits sees it unproved and deletes nothing. One that read its
-- horizon earlier deletes only below that horizon, and every transaction
-- below it had finished, so the build's snapshot already holds its changes.
CREATE TABLE "corpus_generation_routes" (
  "family" text NOT NULL,
  "generation" varchar(32) NOT NULL,
  "route" text NOT NULL,
  "snapshot_version" bigint NOT NULL DEFAULT 0,
  "proved_through" bigint,
  "proved_xid" xid8,
  "winners" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "timeline" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "created_xid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT "corpus_generation_routes_pkey" PRIMARY KEY ("family", "generation", "route"),
  CONSTRAINT "corpus_generation_routes_generation_fk" FOREIGN KEY ("family", "generation") REFERENCES "corpus_index_generations"("family", "generation") ON DELETE CASCADE,
  CONSTRAINT "corpus_generation_routes_family_values" CHECK ("family" IN ('case_law', 'legislation')),
  CONSTRAINT "corpus_generation_routes_snapshot_version_nonnegative" CHECK ("snapshot_version" >= 0),
  CONSTRAINT "corpus_generation_routes_proved_through_nonnegative" CHECK ("proved_through" IS NULL OR "proved_through" >= 0),
  CONSTRAINT "corpus_generation_routes_timeline_nonnegative" CHECK ("timeline" >= 0),
  CONSTRAINT "corpus_generation_routes_winners_object" CHECK (jsonb_typeof("winners") = 'object')
);--> statement-breakpoint
-- A route is inserted unproved and committed before its build snapshot, so
-- the prune holds off until the build proves a position (see above). The
-- insert records its own transaction, so the first proof can tell whether
-- the route has committed.
CREATE FUNCTION public."corpus_generation_routes_start_unproved"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."proved_xid" IS NOT NULL OR NEW."proved_through" IS NOT NULL THEN
    RAISE EXCEPTION 'a corpus generation route starts unproved: commit it before the build takes its snapshot, then record what the build proved'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW."created_xid" := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "corpus_generation_routes_start_unproved"
  BEFORE INSERT ON "corpus_generation_routes"
  FOR EACH ROW EXECUTE FUNCTION public."corpus_generation_routes_start_unproved"();--> statement-breakpoint
-- Whether a route's creating transaction is still open, from its
-- pg_xact_status. NULL means older than commit-log retention: finished.
CREATE FUNCTION public."corpus_generation_routes_creator_open"(status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
RETURN coalesce(status, 'committed') = 'in progress';--> statement-breakpoint
-- A route proves its first position only after the transaction that created
-- it committed (else a prune could not see it while its build snapshot was
-- taken), and a proved position never moves back or returns to unproved
-- (a prune may already have deleted below it).
CREATE FUNCTION public."corpus_generation_routes_prove_forward"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW."created_xid" IS DISTINCT FROM OLD."created_xid" THEN
    RAISE EXCEPTION 'a corpus generation route keeps the transaction that created it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."proved_xid" IS NOT NULL
      AND (NEW."proved_xid" IS NULL OR NEW."proved_xid" < OLD."proved_xid"))
     OR (OLD."proved_through" IS NOT NULL
      AND (NEW."proved_through" IS NULL OR NEW."proved_through" < OLD."proved_through")) THEN
    RAISE EXCEPTION 'a corpus generation route never moves its proved position back'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."proved_xid" IS NULL AND NEW."proved_xid" IS NOT NULL
     AND public."corpus_generation_routes_creator_open"(
       pg_catalog.pg_xact_status(OLD."created_xid")
     ) THEN
    RAISE EXCEPTION 'a corpus generation route proves a position only after the transaction that created it commits'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "corpus_generation_routes_prove_forward"
  BEFORE UPDATE ON "corpus_generation_routes"
  FOR EACH ROW EXECUTE FUNCTION public."corpus_generation_routes_prove_forward"();--> statement-breakpoint
ALTER TABLE "corpus_generation_routes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_generation_routes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access"
  ON "corpus_generation_routes" AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
-- Request code never reads the routes.
REVOKE ALL PRIVILEGES ON TABLE "corpus_generation_routes" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "corpus_generation_routes" TO stella_ingestion;
