-- requires: 20261129150000_corpus_projection_state_insert_order
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An ingest revision may be withdrawn: one the engine refused before
-- persisting any of it, and one whose request never answered and that an
-- exact census, taken after its proof deadline, found empty. Nothing of either
-- is in the index, so no delete is owed.
--
-- The status check is replaced by a superset in the statement that drops its
-- predecessor, NOT VALID: `withdrawn` keeps the offline shape it had and also
-- admits an ingest revision that was never accepted. Every row and every
-- writer of the previous release passes it exactly as it passed its
-- predecessor; the online repair that owns the status checks
-- (`corpus-projection-cleanup-stall`) validates it again.
-- stella-migration-safety: reviewed drop-constraint - The same atomic statement replaces the status check with a superset; every row and every existing writer satisfies it.
ALTER TABLE "corpus_index_projection_intents"
  DROP CONSTRAINT "corpus_index_projection_intents_status_shape",
  ADD CONSTRAINT "corpus_index_projection_intents_status_shape"
    CHECK (CASE "status"
      WHEN 'reserved' THEN
        "lease_token" IS NOT NULL
        AND "append_started_at" IS NULL
        AND "append_committed_at" IS NULL
        AND "applied_at" IS NULL
        AND "append_publish_barrier_at" IS NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'append_started' THEN
        "lease_token" IS NOT NULL
        AND "append_started_at" IS NOT NULL
        AND "append_committed_at" IS NULL
        AND "applied_at" IS NULL
        AND "append_publish_barrier_at" IS NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'append_committed' THEN
        ("lease_token" IS NULL) = ("append_publish_barrier_at" IS NOT NULL)
        AND "append_started_at" IS NOT NULL
        AND "append_committed_at" IS NOT NULL
        AND "applied_at" IS NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'applied' THEN
        "lease_token" IS NULL
        AND "append_started_at" IS NOT NULL
        AND "append_committed_at" IS NOT NULL
        AND "applied_at" IS NOT NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'cleanup_pending' THEN
        "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND "cleanup_not_before" IS NOT NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'cleanup_started' THEN
        "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND "cleanup_not_before" IS NOT NULL
        AND "cleanup_started_at" IS NOT NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'cleanup_committed' THEN
        "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND "cleanup_not_before" IS NOT NULL
        AND "cleanup_started_at" IS NOT NULL
        AND "delete_opstamp" IS NOT NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'cleanup_stalled' THEN
        "lease_token" IS NULL
        AND "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND "cleanup_not_before" IS NOT NULL
        AND "cleanup_started_at" IS NOT NULL
        AND "delete_opstamp" IS NOT NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      WHEN 'settled' THEN
        "lease_token" IS NULL
        AND "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND "cleanup_not_before" IS NOT NULL
        AND "cleanup_started_at" IS NOT NULL
        AND "delete_opstamp" IS NOT NULL
        AND "settled_at" IS NOT NULL
        AND "cancelled_at" IS NULL
      WHEN 'cancelled' THEN
        "lease_token" IS NULL
        AND "append_started_at" IS NULL
        AND "append_committed_at" IS NULL
        AND "applied_at" IS NULL
        AND "append_publish_barrier_at" IS NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NOT NULL
      WHEN 'withdrawn' THEN
        "lease_token" IS NULL
        AND "append_started_at" IS NOT NULL
        AND "append_publish_barrier_at" IS NOT NULL
        AND (
          (
            "append_delivery" = 'offline_indexer'
            AND "append_committed_at" IS NOT NULL
            AND "expected_document_count" IS NOT NULL
          )
          OR (
            "append_delivery" = 'ingest_api'
            AND "append_committed_at" IS NULL
          )
        )
        AND "applied_at" IS NULL
        AND "cleanup_not_before" IS NULL
        AND "cleanup_started_at" IS NULL
        AND "delete_opstamp" IS NULL
        AND "settled_at" IS NULL
        AND "cancelled_at" IS NULL
      ELSE false
    END) NOT VALID;--> statement-breakpoint

-- Two transitions are added, nothing else changes: `append_started ->
-- withdrawn` and `cleanup_pending -> withdrawn`. The guard below admits them
-- only for an ingest revision that was never accepted and that no cleanup
-- claim has touched; no writer of the previous release issues either.
CREATE OR REPLACE FUNCTION "corpus_index_projection_intent_transition_allowed"(
  from_status text,
  to_status text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE from_status
    WHEN 'reserved' THEN to_status IN ('append_started','cancelled')
    WHEN 'append_started' THEN to_status IN ('append_committed','cleanup_pending','withdrawn')
    WHEN 'append_committed' THEN to_status IN ('applied','cleanup_pending','withdrawn')
    WHEN 'applied' THEN to_status = 'cleanup_pending'
    WHEN 'cleanup_pending' THEN to_status IN ('cleanup_started','applied','withdrawn')
    WHEN 'cleanup_started' THEN to_status IN ('cleanup_pending','cleanup_committed')
    WHEN 'cleanup_committed' THEN to_status IN ('settled','cleanup_pending','cleanup_stalled')
    WHEN 'cleanup_stalled' THEN to_status = 'cleanup_pending'
    WHEN 'settled' THEN to_status = 'cleanup_pending'
    WHEN 'withdrawn' THEN to_status = 'cleanup_pending'
    ELSE false
  END
$$;--> statement-breakpoint

-- The guard of 20261124143000_corpus_projection_superseded_copy_restore with
-- one branch added for the two withdrawals; it only admits transitions it
-- refused, and every write of the previous release passes it exactly as it
-- passed its predecessor.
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
     AND NEW."append_started_at" IS DISTINCT FROM OLD."append_started_at" THEN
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
$$;--> statement-breakpoint

-- The online phase builds corpus_index_projection_intents_unknown_ingest_idx
-- (the unknown-outcome census's queue) concurrently.
