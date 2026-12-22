SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The transaction of the latest removal that discarded a source's weekly
-- arrivals. The arrivals recount reads the week in hourly statements before
-- it swaps the snapshot; a removal that its start snapshot cannot see may
-- already be counted, so the swap stores no count for that source. Nullable
-- with no default, so adding it rewrites no stored row.
ALTER TABLE "case_law_sources" ADD COLUMN "arrivals_removed_in" xid8;--> statement-breakpoint

-- The ingestion role's UPDATE on this table is column-scoped: the removal
-- records its transaction through this column only if it is named here.
GRANT SELECT ("arrivals_removed_in"), UPDATE ("arrivals_removed_in")
  ON TABLE "case_law_sources" TO stella_ingestion;
