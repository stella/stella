-- requires: 20261116160000_corpus_index_route_seedings
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The decision-date walk of one route a generation declares walked by date:
-- its cursor, counts and the range of created_seq it made move in the
-- transaction that seeds the page they describe. The generation's id pass
-- waits for it to complete. A status change that takes the generation out of
-- the active set, or back into it, deletes the row (the function replaced at
-- the end); a deleted registration cascades.
CREATE TABLE IF NOT EXISTS "corpus_index_route_date_walks" (
  "family" text NOT NULL,
  "generation" varchar(32) NOT NULL,
  "index_id" varchar(64) NOT NULL,
  "started_at" timestamptz NOT NULL,
  "after_date" date,
  "after_entity_id" uuid,
  "walked_count" bigint DEFAULT 0 NOT NULL,
  "seeded_count" bigint DEFAULT 0 NOT NULL,
  "deferred_count" bigint DEFAULT 0 NOT NULL,
  "first_seq" bigint,
  "last_seq" bigint,
  "completed_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "corpus_index_route_date_walks_pkey"
    PRIMARY KEY ("family", "generation", "index_id"),
  -- Declared with the table, which is created empty: nothing to validate.
  -- The referenced registry holds a handful of rows.
  CONSTRAINT "corpus_index_route_date_walks_generation_fk"
    FOREIGN KEY ("family", "generation")
    REFERENCES "public"."corpus_index_generations"("family", "generation")
    ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "corpus_index_route_date_walks_family_values"
    CHECK ("family" IN ('case_law','legislation')),
  CONSTRAINT "corpus_index_route_date_walks_index_shape"
    CHECK ("index_id" ~ '^[a-z0-9_]+$'),
  CONSTRAINT "corpus_index_route_date_walks_cursor_shape"
    CHECK (("after_date" IS NULL) = ("after_entity_id" IS NULL)),
  CONSTRAINT "corpus_index_route_date_walks_counts"
    CHECK ("walked_count" >= 0 AND "seeded_count" >= 0 AND "deferred_count" >= 0 AND "seeded_count" + "deferred_count" <= "walked_count"),
  CONSTRAINT "corpus_index_route_date_walks_seq_shape"
    CHECK (("first_seq" IS NULL) = ("last_seq" IS NULL) AND ("first_seq" IS NULL) = ("seeded_count" = 0) AND ("first_seq" IS NULL OR "first_seq" <= "last_seq")),
  CONSTRAINT "corpus_index_route_date_walks_completed_shape"
    CHECK ("completed_at" IS NULL OR "completed_at" >= "started_at")
);--> statement-breakpoint

-- Row security is forced, so the owner (the maintenance lane's root handle,
-- which runs the operator walk) and the owner's trigger function below are
-- bound by policy too: the owner policy names the owner, the reader may read
-- and ingestion may write.
ALTER TABLE "corpus_index_route_date_walks"
  ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_index_route_date_walks"
  FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "case_law_global_access"
  ON "corpus_index_route_date_walks"
  AS PERMISSIVE FOR SELECT TO stella
  USING (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access"
  ON "corpus_index_route_date_walks"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "corpus_index_route_date_walk_owner_access"
  ON "corpus_index_route_date_walks"
  AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_date_walks'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_date_walks'::regclass));--> statement-breakpoint

-- The walk writes it; a generation leaving or re-entering the active set
-- deletes it through the function below.
GRANT SELECT ON TABLE "corpus_index_route_date_walks" TO stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "corpus_index_route_date_walks"
  TO stella_ingestion;--> statement-breakpoint

-- The status trigger of 20261116160000_corpus_index_route_seedings now also
-- deletes the generation's date walks: a generation that comes back from
-- retiring missed the changes made while it was out, so it walks again. The
-- trigger and its condition are unchanged; replacing the function takes no
-- lock on the registry.
-- stella-migration-safety: reviewed security-definer - trigger-only function with a fixed search path and PUBLIC execute revoked below; it only deletes the seeding pass and the date walks of the generation whose status changed
CREATE OR REPLACE FUNCTION "forget_corpus_index_generation_seeding"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  DELETE FROM public.corpus_index_generation_seeding_passes
   WHERE family = NEW.family
     AND generation = NEW.generation;
  DELETE FROM public.corpus_index_route_date_walks
   WHERE family = NEW.family
     AND generation = NEW.generation;
  RETURN NULL;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "forget_corpus_index_generation_seeding"() FROM PUBLIC;
