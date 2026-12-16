-- requires: 20261216011900_corpus_address_holds_standalone
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- The last report that removals are overdue, in one row. A new, empty table.
-- corpus_address_holds_created_idx, which serves that report, is built by its
-- online migration entry.
CREATE TABLE "corpus_address_hold_reports" (
  "id" smallint PRIMARY KEY,
  "reported_at" timestamptz NOT NULL,
  "ended_at" timestamptz,
  CONSTRAINT "corpus_address_hold_reports_singleton" CHECK ("id" = 1)
);--> statement-breakpoint
ALTER TABLE "corpus_address_hold_reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_address_hold_reports" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "corpus_address_hold_reports"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "corpus_address_hold_reports" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "corpus_address_hold_reports" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "corpus_address_hold_reports" TO stella_ingestion;
