-- requires: 20261215190100_case_law_coverage_summary_v1_contract
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- Corpus packs whose removal has started and is not yet known to be over: no
-- writer uploads one or points a row into it while its row exists. A new,
-- empty table; nothing in an existing table changes.
CREATE TABLE "corpus_address_holds" (
  "address" varchar(512) PRIMARY KEY,
  "attempted_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "corpus_address_holds_address_is_pack"
    CHECK ("address" ~ '^legal-corpus/packs/jurisdiction=[^/]+/[0-9a-f]{64}[.]stlpack$')
);--> statement-breakpoint
ALTER TABLE "corpus_address_holds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "corpus_address_holds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "corpus_address_holds"
  AS PERMISSIVE FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "corpus_address_holds" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "corpus_address_holds" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "corpus_address_holds" TO stella_ingestion;
