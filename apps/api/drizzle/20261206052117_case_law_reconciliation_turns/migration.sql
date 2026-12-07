-- requires: 20261205072500_case_law_complete_listing_checkpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

ALTER TABLE "case_law_sources" ADD COLUMN "ingestion_lease_reconciliation" boolean;--> statement-breakpoint
GRANT SELECT ("ingestion_lease_reconciliation"), UPDATE ("ingestion_lease_reconciliation")
  ON TABLE "case_law_sources" TO stella_ingestion;--> statement-breakpoint

CREATE TABLE "case_law_reconciliation_walks" (
  "id" uuid PRIMARY KEY NOT NULL,
  "source_id" uuid NOT NULL UNIQUE,
  "slice" varchar(64) NOT NULL,
  "reason" text NOT NULL,
  "reader_revision" text NOT NULL,
  "observed_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "phase" text NOT NULL,
  "pages_done" integer NOT NULL,
  "total_pages" integer,
  "applied_through" integer NOT NULL,
  CONSTRAINT "case_law_reconciliation_walks_source_id_case_law_sources_id_fk"
    FOREIGN KEY ("source_id") REFERENCES "case_law_sources" ("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_reconciliation_walks_position" CHECK (
    "phase" IN ('listing', 'verification', 'applying') AND "pages_done" >= 0
    AND ("total_pages" IS NULL OR "total_pages" >= "pages_done") AND "applied_through" >= 0
  )
);--> statement-breakpoint
CREATE INDEX "case_law_reconciliation_walks_expiry_idx" ON "case_law_reconciliation_walks" ("expires_at");--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_walks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_walks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_reconciliation_walks"
  FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "case_law_global_access" ON "case_law_reconciliation_walks"
  FOR SELECT TO stella USING (true);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_reconciliation_walks" TO stella_ingestion;--> statement-breakpoint
GRANT SELECT ("source_id", "slice", "phase", "pages_done", "total_pages", "expires_at")
  ON TABLE "case_law_reconciliation_walks" TO stella;--> statement-breakpoint

CREATE TABLE "case_law_reconciliation_walk_pages" (
  "walk_id" uuid NOT NULL,
  "pass" text NOT NULL,
  "page" integer NOT NULL,
  "payload" jsonb NOT NULL,
  CONSTRAINT "case_law_reconciliation_walk_pages_pkey" PRIMARY KEY ("walk_id", "pass", "page"),
  CONSTRAINT "case_law_reconciliation_walk_pages_walk_fk"
    FOREIGN KEY ("walk_id") REFERENCES "case_law_reconciliation_walks" ("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_reconciliation_walk_pages_position" CHECK (
    "pass" IN ('listing', 'verification') AND "page" >= 0
  )
);--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_walk_pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_reconciliation_walk_pages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_reconciliation_walk_pages"
  FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "case_law_reconciliation_walk_pages" TO stella_ingestion;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_reconciliation_walk_pages" FROM stella;--> statement-breakpoint

CREATE TABLE "case_law_whole_source_rollover_charges" (
  "id" uuid PRIMARY KEY NOT NULL,
  "source_id" uuid NOT NULL,
  "day" date NOT NULL,
  "cost" integer NOT NULL,
  CONSTRAINT "case_law_whole_source_rollover_source_fk"
    FOREIGN KEY ("source_id") REFERENCES "case_law_sources" ("id") ON DELETE CASCADE,
  CONSTRAINT "case_law_whole_source_rollover_source_day_uniq" UNIQUE ("source_id", "day"),
  CONSTRAINT "case_law_whole_source_rollover_cost_positive" CHECK ("cost" > 0)
);--> statement-breakpoint
CREATE INDEX "case_law_whole_source_rollover_day_idx" ON "case_law_whole_source_rollover_charges" ("day");--> statement-breakpoint
ALTER TABLE "case_law_whole_source_rollover_charges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_whole_source_rollover_charges" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_whole_source_rollover_charges"
  FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_whole_source_rollover_charges" TO stella_ingestion;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_whole_source_rollover_charges" FROM stella;
