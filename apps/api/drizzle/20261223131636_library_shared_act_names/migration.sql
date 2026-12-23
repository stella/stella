SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A citation by a name two acts bore in turn can say why it is left open.
-- The check is replaced in one statement and only admits one value more, so
-- every stored row satisfies it. It is validated online after deployment
-- (library-stated-citations-constraint-validation.ts), as the first one was.
-- stella-migration-safety: reviewed drop-constraint - drops only this check by name and re-adds it with `act_name_shared` added in the same statement; no row data is touched. Rollback is the same statement without it, once no row holds that value.
ALTER TABLE "library_citation_occurrences"
  DROP CONSTRAINT IF EXISTS "library_citation_occurrences_resolution_reason_check",
  ADD CONSTRAINT "library_citation_occurrences_resolution_reason_check" CHECK ("library_citation_occurrences"."resolution_reason" IN ('act_not_held', 'no_text_on_date', 'provision_not_found', 'decision_not_held', 'address_not_understood', 'reference_not_found', 'not_checked', 'act_name_shared')) NOT VALID;
