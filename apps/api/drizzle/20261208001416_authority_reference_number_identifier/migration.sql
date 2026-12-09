-- requires: 20261018120000_authority_decision_identifier_type
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- An authority's reference number numbers one issued document, apart from the
-- file number its proceeding shares with every other document: it becomes the
-- identifier type `authority-reference-number`, on decision identifiers and on
-- citations. A citation naming one whole may link a decision dated after the
-- citing one, under its own resolution rule `order-exempt-document-number`.
--
-- Each check is dropped by name and re-added with a strict superset of the
-- values it accepted, in one statement, so no running task observes a column
-- unconstrained and every stored row still satisfies it. NOT VALID with no
-- VALIDATE to follow: widening an IN list leaves nothing to scan, and the
-- citation table is registered high-volume. Rollback is the same statements
-- without the new values, safe once no row holds them.

-- stella-migration-safety: reviewed drop-constraint - drops only this check
-- constraint by name and re-adds it with a wider value set in the same
-- statement; no row data is touched.
ALTER TABLE "case_law_decision_identifiers"
  DROP CONSTRAINT IF EXISTS "case_law_decision_identifiers_type_values",
  ADD CONSTRAINT "case_law_decision_identifiers_type_values"
  CHECK ("type" IN ('authority-decision-number', 'authority-reference-number', 'case-number', 'commission-case-number', 'ecli', 'neutral-citation', 'reporter-citation')) NOT VALID;
--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - drops only this check
-- constraint by name and re-adds it with a wider value set in the same
-- statement; no row data is touched.
ALTER TABLE "case_law_citations"
  DROP CONSTRAINT IF EXISTS "citations_identifier_type_values",
  ADD CONSTRAINT "citations_identifier_type_values"
  CHECK ("identifier_type" IN ('authority-decision-number', 'authority-reference-number', 'case-number', 'commission-case-number', 'ecli', 'neutral-citation', 'reporter-citation')) NOT VALID;
--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - drops only this check
-- constraint by name and re-adds it with a wider value set in the same
-- statement; no row data is touched.
ALTER TABLE "case_law_citations"
  DROP CONSTRAINT IF EXISTS "citations_resolution_rule_id_values",
  ADD CONSTRAINT "citations_resolution_rule_id_values"
  CHECK ("resolution_rule_id" IN ('unique-key', 'sheet-number', 'decision-date', 'type-hint', 'court-hint', 'one-file-merits', 'order-exempt-document-number')) NOT VALID;
--> statement-breakpoint

-- The census reports resolved citations under every rule
-- (CITATION_CENSUS_RULE_BUCKETS), so its rule branch gains the new one. The
-- other two branches are unchanged; a CHECK can only be replaced whole.
-- stella-migration-safety: reviewed drop-constraint - drops only this check
-- constraint by name and re-adds it with the rule branch widened in the same
-- statement; no row data is touched.
ALTER TABLE "case_law_citation_resolution_census"
  DROP CONSTRAINT IF EXISTS "case_law_citation_resolution_census_bucket_values",
  ADD CONSTRAINT "case_law_citation_resolution_census_bucket_values"
  CHECK (
    ("kind" = 'status' AND "bucket" IN ('pending', 'resolved', 'unmatched', 'ambiguous'))
    OR ("kind" = 'rule' AND "bucket" IN ('unique-key', 'sheet-number', 'decision-date', 'type-hint', 'court-hint', 'one-file-merits', 'order-exempt-document-number', 'unattributed'))
    OR ("kind" = 'shape' AND "bucket" IN ('at-cap', 'cross-court', 'untyped', 'one-file-merits', 'orders-only', 'merits-only', 'other'))
  ) NOT VALID;
