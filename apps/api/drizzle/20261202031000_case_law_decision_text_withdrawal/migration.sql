-- requires: 20261201223000_case_law_decision_source_redistribution_grant
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- When a decision's document was taken back while its identity stays
-- published. Nullable with no default: the column is added to the catalogue
-- only, no stored row is rewritten. A writer that does not name it leaves it
-- as it is.
ALTER TABLE "case_law_decisions"
  ADD COLUMN "text_withdrawn_at" timestamp with time zone;--> statement-breakpoint

-- The decision views expand SELECT * when defined, so they are redefined to
-- carry the new column with their filters unchanged.
CREATE OR REPLACE VIEW "case_law_published_decisions" AS
SELECT *
FROM "case_law_decisions"
WHERE (redacted_at IS NULL AND jsonb_extract_path_text(metadata, '_stellaPartialObservation', 'isListingOnly') is distinct from 'true');--> statement-breakpoint

CREATE OR REPLACE VIEW "case_law_unredacted_decisions" AS
SELECT *
FROM "case_law_decisions"
WHERE redacted_at IS NULL;--> statement-breakpoint

-- Every copy kept outside the decision (saved answers, annotations, chat)
-- is masked through this view. A decision whose document was taken back
-- counts as withdrawn there too, from the moment the withdrawal starts.
CREATE OR REPLACE VIEW "case_law_withdrawal_status" AS
SELECT id AS decision_id, 'withdrawn'::text AS status,
  coalesce(redacted_at, text_withdrawn_at) AS withdrawn_at
FROM "case_law_decisions"
WHERE redacted_at IS NOT NULL OR text_withdrawn_at IS NOT NULL;--> statement-breakpoint

-- generated case-law decision view grants: start
GRANT SELECT ("id", "source_id", "case_number", "case_number_type", "slug", "ecli", "citation_key", "docket_family_key", "court", "court_id", "country", "language", "language_group_key", "decision_date", "decision_type", "fulltext", "sections", "document_ast", "analysis", "source_url", "document_url", "metadata", "redacted_at", "citation_authority", "citation_count", "text_s3_key", "ast_s3_key", "content_hash", "indexed_hash", "created_at", "updated_at", "extraction_warnings", "source_redistribution", "text_withdrawn_at") ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_public_law_reader";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_caselaw_reader";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_ingestion";
-- generated case-law decision view grants: end
