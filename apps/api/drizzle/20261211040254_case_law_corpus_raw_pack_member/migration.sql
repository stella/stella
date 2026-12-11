SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- stella-migration-safety: reviewed drop-constraint - Replaces the member kind check in the same transaction with a superset of allowed values.
ALTER TABLE "case_law_corpus_pack_refs"
  DROP CONSTRAINT "case_law_corpus_pack_refs_kind_values";--> statement-breakpoint

ALTER TABLE "case_law_corpus_pack_refs"
  ADD CONSTRAINT "case_law_corpus_pack_refs_kind_values"
    CHECK ("kind" IN ('text', 'sections', 'ast', 'raw')) NOT VALID;
