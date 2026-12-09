SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- What one generation is told about one jurisdiction it covers, when it is
-- not the manifest's default (upsert): erase-only keeps the copies the
-- generation already holds until an erasure removes them and adds nothing
-- new. Created empty: without a row every covered jurisdiction is upserted,
-- which is what every generation does today. A row is written only by the
-- operator command (corpus-generation route-mode) through
-- setCorpusIndexRouteModeTx, and cascades with its generation.
CREATE TABLE "corpus_index_generation_route_modes" (
  "family" text NOT NULL,
  "generation" varchar(32) NOT NULL,
  "jurisdiction" varchar(3) NOT NULL,
  "mode" text NOT NULL,
  "actor" varchar(128) NOT NULL,
  "reason" varchar(2048) NOT NULL,
  "set_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "corpus_index_generation_route_modes_pkey"
    PRIMARY KEY ("family", "generation", "jurisdiction"),
  -- Declared with the table, which is created empty: nothing to validate.
  -- The referenced registry holds a handful of rows.
  CONSTRAINT "corpus_index_generation_route_modes_generation_fk"
    FOREIGN KEY ("family", "generation")
    REFERENCES "public"."corpus_index_generations"("family", "generation")
    ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "corpus_index_generation_route_modes_family_values"
    CHECK ("family" IN ('case_law','legislation')),
  CONSTRAINT "corpus_index_generation_route_modes_jurisdiction_shape"
    CHECK ("jurisdiction" ~ '^[A-Z]{2,3}$'),
  CONSTRAINT "corpus_index_generation_route_modes_mode_values"
    CHECK ("mode" IN ('upsert','erase-only')),
  CONSTRAINT "corpus_index_generation_route_modes_actor_shape"
    CHECK ("actor" ~ '^[a-z0-9][a-z0-9:._@/-]*$'),
  CONSTRAINT "corpus_index_generation_route_modes_reason_present"
    CHECK (length(btrim("reason")) > 0)
);--> statement-breakpoint

-- Row security is forced, so the table owner is bound by policy too: the
-- owner policy names the owner, the request role may read and ingestion may
-- write.
ALTER TABLE "corpus_index_generation_route_modes"
  ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_index_generation_route_modes"
  FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY "corpus_index_generation_route_modes_owner_access"
  ON "corpus_index_generation_route_modes" AS PERMISSIVE FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_generation_route_modes'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_generation_route_modes'::regclass));--> statement-breakpoint
CREATE POLICY "case_law_global_access"
  ON "corpus_index_generation_route_modes"
  AS PERMISSIVE FOR SELECT TO stella
  USING (true);--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access"
  ON "corpus_index_generation_route_modes"
  AS PERMISSIVE FOR ALL TO stella_ingestion
  USING (true) WITH CHECK (true);--> statement-breakpoint

-- Desired writers read the modes with the registry under either role; only
-- the operator command sets one, and a row is never deleted but with its
-- generation.
REVOKE ALL PRIVILEGES ON TABLE "corpus_index_generation_route_modes" FROM PUBLIC;--> statement-breakpoint
GRANT SELECT ON TABLE "corpus_index_generation_route_modes" TO stella;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "corpus_index_generation_route_modes"
  TO stella_ingestion;--> statement-breakpoint
GRANT UPDATE ("mode", "actor", "reason", "set_at")
  ON TABLE "corpus_index_generation_route_modes" TO stella_ingestion;
