SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The version of the derivation a decision's stored outgoing citations came
-- from, stamped by the write that rewrites them. Null records none: a replay
-- reads such a row's input proof as stale and writes it again. Nullable with
-- no default, so no stored row is rewritten. Ingestion-only state: the
-- decision read views do not carry it, so they are unchanged.
ALTER TABLE "case_law_decisions"
  ADD COLUMN "citation_extraction_version" smallint;
