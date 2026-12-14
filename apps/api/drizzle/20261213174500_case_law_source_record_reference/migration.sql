-- requires: 20261209160306_authority_reference_number_primary
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The publisher's record address is stored on the decision and its identifier
-- rows. The citation constraint deliberately keeps the previous vocabulary.
-- stella-migration-safety: reviewed drop-constraint - widens only the named
-- identifier check atomically, retaining every previously permitted value.
ALTER TABLE "case_law_decision_identifiers"
  DROP CONSTRAINT "case_law_decision_identifiers_type_values",
  ADD CONSTRAINT "case_law_decision_identifiers_type_values"
  CHECK ("type" IN ('authority-decision-number', 'authority-reference-number', 'case-number', 'commission-case-number', 'ecli', 'neutral-citation', 'reporter-citation', 'source-record')) NOT VALID;
--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - widens only the named
-- primary reference check atomically, preserving existing rows and defaults.
ALTER TABLE "case_law_decisions"
  DROP CONSTRAINT "case_law_decisions_case_number_type_values",
  ADD CONSTRAINT "case_law_decisions_case_number_type_values"
  CHECK ("case_number_type" IN ('case-number', 'authority-reference-number', 'neutral-citation', 'reporter-citation', 'source-record')) NOT VALID;
