SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The order projection states are inserted in, so a generation flip re-reads
-- only the serving states inserted after its coverage walk began instead of
-- counting every walked page again under its fence.
--
-- Only adds: a sequence, a nullable column with no default (catalog-only, no
-- rewrite) and the row triggers that stamp it on insert and keep it fixed;
-- an update that leaves the column out of its SET list fires neither.
-- Rows inserted before this migration keep NULL; this transaction's ACCESS
-- EXCLUSIVE lock waits for every inserting transaction, so each of them had
-- committed or rolled back first. The partial index over the stamped rows is
-- built by its own online entry.
--
-- The value is taken in a BEFORE ROW trigger, so it runs after the BEFORE
-- STATEMENT trigger `corpus_projection_states_mutation_fence` has joined the
-- shared side of the projection mutation fence: no state takes a value while
-- the exclusive side is held, and a value read under it bounds every row
-- inserted before. CACHE 1 keeps values ordered across sessions.
CREATE SEQUENCE "corpus_index_projection_states_created_seq"
  INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint

ALTER TABLE "corpus_index_projection_states"
  ADD COLUMN "created_seq" bigint;--> statement-breakpoint

-- A definer function, so every inserting role takes a value without a grant
-- on the sequence of its own.
-- stella-migration-safety: reviewed security-definer - fixed search path, PUBLIC execute revoked; it only takes the next value of its own sequence for the row being inserted and refuses a change to it, reading and writing nothing else
CREATE FUNCTION "stamp_corpus_projection_state_created_seq"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."created_seq" := pg_catalog.nextval(
      'public.corpus_index_projection_states_created_seq'::regclass
    );
    RETURN NEW;
  END IF;
  IF NEW."created_seq" IS DISTINCT FROM OLD."created_seq" THEN
    RAISE EXCEPTION 'corpus index projection state insert order is set on insert only';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION "stamp_corpus_projection_state_created_seq"()
  FROM PUBLIC;--> statement-breakpoint

CREATE TRIGGER "corpus_projection_states_created_seq_stamp"
  BEFORE INSERT ON "corpus_index_projection_states"
  FOR EACH ROW
  EXECUTE FUNCTION "stamp_corpus_projection_state_created_seq"();--> statement-breakpoint

CREATE TRIGGER "corpus_projection_states_created_seq_fixed"
  BEFORE UPDATE OF "created_seq" ON "corpus_index_projection_states"
  FOR EACH ROW
  EXECUTE FUNCTION "stamp_corpus_projection_state_created_seq"();--> statement-breakpoint

-- Fire in every session, a replica-role one included, so no state is
-- inserted without joining the fence and taking its value; only the table
-- owner can still disable them outright.
ALTER TABLE "corpus_index_projection_states" ENABLE ALWAYS TRIGGER "corpus_projection_states_mutation_fence";--> statement-breakpoint
ALTER TABLE "corpus_index_projection_states" ENABLE ALWAYS TRIGGER "corpus_projection_states_created_seq_stamp";--> statement-breakpoint
ALTER TABLE "corpus_index_projection_states" ENABLE ALWAYS TRIGGER "corpus_projection_states_created_seq_fixed";
