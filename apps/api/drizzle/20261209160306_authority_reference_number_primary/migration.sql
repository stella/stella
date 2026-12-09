-- requires: 20261208001416_authority_reference_number_identifier
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- An authority known by the reference numbers of its decisions stores that
-- number as the decision's primary reference, typed
-- `authority-reference-number` rather than as a docket.
--
-- The check is dropped by name and re-added with a strict superset of the
-- values it accepted, in one statement, so no running task observes the
-- column unconstrained and every stored row still satisfies it. NOT VALID
-- with no VALIDATE to follow: widening an IN list leaves nothing to scan.
-- Rollback is the same statement without the new value, safe once no row
-- holds it.

-- stella-migration-safety: reviewed drop-constraint - drops only this check
-- constraint by name and re-adds it with a wider value set in the same
-- statement; no row data is touched.
ALTER TABLE "case_law_decisions"
  DROP CONSTRAINT IF EXISTS "case_law_decisions_case_number_type_values",
  ADD CONSTRAINT "case_law_decisions_case_number_type_values"
  CHECK ("case_number_type" IN ('case-number', 'authority-reference-number', 'neutral-citation', 'reporter-citation')) NOT VALID;
