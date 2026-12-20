-- requires: 20261218170000_case_law_decision_alias_pair_kind
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- An alias may also join two documents one source publishes of one ruling. No
-- stored alias has the new kind, so the widened check holds for every row.
-- stella-migration-safety: reviewed drop-constraint - replaced in this statement by a check that admits both existing kinds and adds one. A failed migration rolls back both.
ALTER TABLE "case_law_decision_aliases"
  DROP CONSTRAINT "case_law_decision_aliases_pair_kind_check",
  -- squawk-ignore constraint-missing-not-valid -- the statement already holds the exclusive lock for the drop; the validating scan reads only the alias table and is bounded by the timeouts above
  ADD CONSTRAINT "case_law_decision_aliases_pair_kind_check"
  CHECK ("pair_kind" IN ('republished', 'collection-part', 'source-twin'));
