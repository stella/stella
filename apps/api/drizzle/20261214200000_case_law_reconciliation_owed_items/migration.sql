SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An owed item: named by a proven listing and never tried. The status check
-- is widened in one statement, so the column is never unconstrained; every
-- stored row already satisfies the wider check, so it is added NOT VALID.
-- The due index over parked and owed rows is built after deploy by the
-- online phase (indexes-case-law-reconciliation-items-open-due-idx).
-- stella-migration-safety: reviewed drop-constraint - The status check is replaced by a superset of its accepted values in the same statement; code before this release writes only values both accept, and a rollback leaves the wider check in place.
ALTER TABLE "case_law_reconciliation_items"
  DROP CONSTRAINT "case_law_reconciliation_items_status_values",
  ADD CONSTRAINT "case_law_reconciliation_items_status_values"
  CHECK ("status" IN ('parked', 'terminal', 'owed')) NOT VALID;
