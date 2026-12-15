-- requires: 20261201023800_corpus_projection_ingest_withdrawal
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A revision too large for one ingest request is sent as sequential parts
-- under one lease, and the unknown-outcome barrier must cover the last part
-- sent: the writer records each later part's start in `append_started_at`
-- before sending it. The guard refused every change of a recorded start, so
-- the second part of every multipart revision failed.
--
-- The guard of 20261201023800_corpus_projection_ingest_withdrawal with that
-- one branch narrowed: a recorded start may move, strictly forward and never
-- past the transaction's clock, only while an ingest revision stays
-- `append_started` under the same live lease with nothing committed. Every
-- other change of the start is refused as before. The guard only admits a
-- write it refused, so every write of the previous release passes it exactly
-- as it passed its predecessor. Replacing a function takes no table lock.
CREATE OR REPLACE FUNCTION "guard_corpus_index_projection_intent_update"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  transition_allowed boolean;
BEGIN
  IF (NEW."id", NEW."family", NEW."generation", NEW."entity_id", NEW."epoch", NEW."fingerprint", NEW."index_id", NEW."created_at")
     IS DISTINCT FROM
     (OLD."id", OLD."family", OLD."generation", OLD."entity_id", OLD."epoch", OLD."fingerprint", OLD."index_id", OLD."created_at") THEN
    RAISE EXCEPTION 'corpus index projection intent identity is immutable';
  END IF;

  IF NEW."cleanup_attempts" < OLD."cleanup_attempts" THEN
    RAISE EXCEPTION 'corpus index projection cleanup attempts cannot decrease';
  END IF;

  IF OLD."append_started_at" IS NOT NULL
     AND NEW."append_started_at" IS DISTINCT FROM OLD."append_started_at"
     -- COALESCE: an unknown comparison (a start cleared to NULL) refuses.
     AND NOT COALESCE((
       -- The next part of a multipart ingest revision, under its own lease.
       OLD."status" = 'append_started'
       AND NEW."status" = 'append_started'
       AND OLD."append_delivery" = 'ingest_api'
       AND OLD."append_committed_at" IS NULL
       AND NEW."append_committed_at" IS NULL
       AND OLD."lease_token" IS NOT NULL
       AND NEW."lease_token" = OLD."lease_token"
       AND OLD."lease_expires_at" > NEW."append_started_at"
       AND NEW."append_started_at" > OLD."append_started_at"
       AND NEW."append_started_at" <= clock_timestamp()
     ), false) THEN
    RAISE EXCEPTION 'corpus index append start is immutable once recorded';
  END IF;
  IF OLD."append_started_at" IS NOT NULL
     AND (NEW."append_delivery", NEW."append_request_id")
         IS DISTINCT FROM (OLD."append_delivery", OLD."append_request_id") THEN
    RAISE EXCEPTION 'corpus index append delivery is immutable once started';
  END IF;
  IF OLD."append_committed_at" IS NOT NULL
     AND NEW."append_committed_at" IS DISTINCT FROM OLD."append_committed_at" THEN
    RAISE EXCEPTION 'corpus index append commit is immutable once recorded';
  END IF;
  IF OLD."append_committed_at" IS NOT NULL
     AND NEW."append_fault" IS DISTINCT FROM OLD."append_fault" THEN
    RAISE EXCEPTION 'corpus index append fault is immutable once committed';
  END IF;
  IF OLD."applied_at" IS NOT NULL
     AND NEW."applied_at" IS DISTINCT FROM OLD."applied_at" THEN
    RAISE EXCEPTION 'corpus index apply time is immutable once recorded';
  END IF;
  IF OLD."append_publish_barrier_at" IS NOT NULL
     AND NEW."append_publish_barrier_at" IS DISTINCT FROM OLD."append_publish_barrier_at" THEN
    RAISE EXCEPTION 'corpus index append barrier is immutable once recorded';
  END IF;

  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    transition_allowed := corpus_index_projection_intent_transition_allowed(
      OLD."status",
      NEW."status"
    );
    IF NOT transition_allowed THEN
      RAISE EXCEPTION 'invalid corpus index projection intent transition: % -> %', OLD."status", NEW."status";
    END IF;
    IF OLD."status" = 'cleanup_pending' AND NEW."status" = 'applied' THEN
      -- A restore is not a new append: the state's desired epoch has moved
      -- past this revision, which is why it was queued.
      IF NEW."cleanup_attempts" <> 0
         OR NOT corpus_index_projection_queued_copy_is_kept(OLD) THEN
        RAISE EXCEPTION 'only a queued copy its upsert state keeps serving can be restored';
      END IF;
    ELSIF NEW."status" = 'withdrawn' AND OLD."status" IN ('append_started','cleanup_pending') THEN
      -- An ingest revision is withdrawn only when nothing of it can be in the
      -- index: refused before persisting, or never accepted and counted empty
      -- by a census. A cleanup claim may have deleted part of a revision, so
      -- only one no claim has touched qualifies.
      IF OLD."append_delivery" <> 'ingest_api'
         OR OLD."append_committed_at" IS NOT NULL
         OR NEW."cleanup_attempts" <> 0 THEN
        RAISE EXCEPTION 'only a never-accepted, never-claimed ingest revision can be withdrawn before commit';
      END IF;
    ELSIF NEW."status" IN ('append_started','append_committed','applied')
    THEN
      PERFORM 1
      FROM "corpus_index_projection_states" state
      WHERE state."family" = NEW."family"
        AND state."generation" = NEW."generation"
        AND state."entity_id" = NEW."entity_id"
        AND state."desired_action" = 'upsert'
        AND state."desired_epoch" = NEW."epoch"
        AND state."desired_fingerprint" = NEW."fingerprint"
        AND state."desired_index_id" = NEW."index_id"
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'stale corpus index projection intent cannot advance';
      END IF;
    END IF;
  END IF;

  IF OLD."status" = 'applied' AND NEW."status" = 'cleanup_pending'
     AND EXISTS (
       SELECT 1 FROM "corpus_index_projection_states" state
       WHERE state."applied_revision" = OLD."id"
         AND state."desired_action" <> 'erase'
         AND state."desired_epoch" <= OLD."epoch"
         AND NOT (
           state."work_status" = 'repair_scheduled'
           AND state."desired_action" = 'upsert'
           AND state."desired_epoch" = OLD."epoch"
           AND state."desired_fingerprint" = OLD."fingerprint"
           AND state."desired_index_id" = OLD."index_id"
         )
     ) THEN
    RAISE EXCEPTION 'current corpus index projection revision requires newer desired state or exact repair before cleanup';
  END IF;

  RETURN NEW;
END;
$$;
