-- requires: 20261112025400_legal_list_claim_carry_over
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The reason check exempts, by their recorded time, the review events stored
-- without a reason before reasons were required, so the check can be
-- validated instead of staying NOT VALID for good. Every event recorded after
-- reasons were required was checked when it was written, so a cutoff later
-- than that release admits nothing the old check refused; a reason that is
-- given is held to its shape whenever it was recorded. Every row the old
-- check admits, the new one admits too. It is added NOT VALID so no stored
-- row is scanned under the lock; the online constraint validation scans the
-- table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - drops only the reason check by name and re-adds it, widened to reasonless events recorded before the cutoff, in the same statement; no row data is touched. Rollback is the same statement with the previous expression.
ALTER TABLE "legal_list_claim_review_events"
  DROP CONSTRAINT IF EXISTS "legal_list_claim_review_events_reason_check",
  ADD CONSTRAINT "legal_list_claim_review_events_reason_check"
  CHECK (CASE WHEN "payload"->'reason' IS NULL
    THEN "kind" NOT IN ('override', 'reopen', 'record-conflict')
      OR "carried_from_event_id" IS NOT NULL
      OR "created_at" < '2026-12-09 00:00:00+00'::timestamptz
    ELSE "kind" IN ('status', 'override', 'reopen', 'record-conflict', 'fact-link')
      AND jsonb_typeof("payload"->'reason') = 'string'
      AND char_length(btrim("payload"->>'reason')) BETWEEN 1 AND 10000
    END) NOT VALID;
