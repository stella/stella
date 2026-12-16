SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Admit the refused state: the hold of an absorption whose decision takes no
-- more rows, settled with the tag of that failure. The check is replaced
-- under the same name; the replacement lists every earlier state, so no row
-- the old check admitted is refused, and the online constraint validation
-- scans the table outside this migration.
-- stella-migration-safety: reviewed drop-constraint - Drops only the hold state check replaced below in the same transaction; no row data or unrelated constraints are changed.
ALTER TABLE "case_law_withdrawal_holds"
  DROP CONSTRAINT "case_law_withdrawal_holds_state_values";--> statement-breakpoint

ALTER TABLE "case_law_withdrawal_holds"
  ADD CONSTRAINT "case_law_withdrawal_holds_state_values"
    CHECK ("state" IN ('pending', 'absorbed', 'cannot-rebuild', 'refused')) NOT VALID;
