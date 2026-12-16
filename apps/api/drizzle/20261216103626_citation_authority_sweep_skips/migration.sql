SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The decisions the citation-authority sweep skipped, held by another writer,
-- when it last reached them. A constant default on a one-row table.
ALTER TABLE "case_law_citation_authority_sweep"
  ADD COLUMN "skipped_decision_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;
