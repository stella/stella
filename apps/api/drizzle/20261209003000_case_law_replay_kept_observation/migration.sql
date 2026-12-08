SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Admit the kept-observation receipt reason: a replayed observation less
-- detailed than the decision it keeps, recorded without the kept document's
-- parse. The check is replaced under the same name, so a release that
-- validates it still finds it; the replacement lists every earlier reason, so
-- no row the old check admitted is refused, and the online constraint
-- validation scans the table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the receipt reason check replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "case_law_replay_blocked"
  DROP CONSTRAINT "case_law_replay_blocked_reason_check";--> statement-breakpoint

ALTER TABLE "case_law_replay_blocked"
  ADD CONSTRAINT "case_law_replay_blocked_reason_check"
    CHECK ("reason" IN ('missing-payload', 'incomplete-metadata', 'identity-mismatch', 'raw-fidelity-lost', 'unsupported-content', 'no-document', 'supplement', 'kept-observation')) NOT VALID;
