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
-- is created with proved_xid = pg_snapshot_xmin of the build's own snapshot,
-- in the transaction that takes that snapshot, never 0. A tailer proves only
-- below its snapshot's xmin, and xmin never decreases, so a new route's
-- proved_xid is at least every existing route's, which is at least the prune
-- horizon: a concurrent prune deletes nothing a new route needs.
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
  CONSTRAINT "corpus_generation_routes_pkey" PRIMARY KEY ("family", "generation", "route"),
  CONSTRAINT "corpus_generation_routes_generation_fk" FOREIGN KEY ("family", "generation") REFERENCES "corpus_index_generations"("family", "generation") ON DELETE CASCADE,
  CONSTRAINT "corpus_generation_routes_family_values" CHECK ("family" IN ('case_law', 'legislation')),
  CONSTRAINT "corpus_generation_routes_snapshot_version_nonnegative" CHECK ("snapshot_version" >= 0),
  CONSTRAINT "corpus_generation_routes_proved_through_nonnegative" CHECK ("proved_through" IS NULL OR "proved_through" >= 0),
  CONSTRAINT "corpus_generation_routes_timeline_nonnegative" CHECK ("timeline" >= 0),
  CONSTRAINT "corpus_generation_routes_winners_object" CHECK (jsonb_typeof("winners") = 'object')
);--> statement-breakpoint
ALTER TABLE "corpus_generation_routes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_generation_routes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access"
  ON "corpus_generation_routes" AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
-- Request code never reads the routes.
REVOKE ALL PRIVILEGES ON TABLE "corpus_generation_routes" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "corpus_generation_routes" TO stella_ingestion;
