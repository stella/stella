-- requires: 20261201024000_case_law_decision_source_redistribution
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint

-- The public listing narrows its walk by source_redistribution. The release
-- that added the column already permits this grant, so readers still running
-- it accept the role.
-- generated case-law decision view grants: start
GRANT SELECT ("id", "source_id", "case_number", "case_number_type", "slug", "ecli", "citation_key", "docket_family_key", "court", "court_id", "country", "language", "language_group_key", "decision_date", "decision_type", "fulltext", "sections", "document_ast", "analysis", "source_url", "document_url", "metadata", "redacted_at", "citation_authority", "citation_count", "text_s3_key", "ast_s3_key", "content_hash", "indexed_hash", "created_at", "updated_at", "extraction_warnings", "source_redistribution") ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_public_law_reader";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_caselaw_reader";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella";--> statement-breakpoint

GRANT SELECT ON TABLE "case_law_published_decisions", "case_law_unredacted_decisions" TO "stella_ingestion";
-- generated case-law decision view grants: end

-- The index of each source's withheld decisions, which the redistribution
-- invariant reads, is built concurrently after deploy by its online
-- migration entry in src/db/online-migration-entries/.
