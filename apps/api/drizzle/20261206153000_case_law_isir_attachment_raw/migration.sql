-- requires: 20261206092300_case_law_isir_struck_off_proceedings
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "case_law_isir_attachment_raw" (
  "raw_key" varchar(512) PRIMARY KEY,
  "source_id" uuid NOT NULL,
  "source_document_id" varchar(512) NOT NULL,
  "host_decision_id" uuid NOT NULL,
  "file_mark" varchar(128) NOT NULL,
  "court_code" varchar(64),
  "settle_after" timestamptz NOT NULL,
  "next_attempt_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "case_law_isir_attachment_raw_payload_key" CHECK (
    "raw_key" ~ ('^case-law/raw/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/documents/' || "host_decision_id"::text || '/payloads/[0-9a-f]{64}$')
  )
);--> statement-breakpoint
CREATE INDEX "case_law_isir_attachment_raw_proceeding_idx"
  ON "case_law_isir_attachment_raw" ("source_id", "file_mark", "court_code", "next_attempt_at", "raw_key");--> statement-breakpoint
ALTER TABLE "case_law_isir_attachment_raw" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_isir_attachment_raw" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_isir_attachment_raw"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_attachment_raw" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_attachment_raw" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "case_law_isir_attachment_raw" TO "stella_ingestion";--> statement-breakpoint

CREATE TABLE "case_law_isir_attachment_raw_scans" (
  "host_source_id" uuid PRIMARY KEY,
  "after_key" varchar(512),
  "completed_at" timestamptz,
  "unresolved" integer DEFAULT 0 NOT NULL,
  "revision" bigint DEFAULT 0 NOT NULL
);--> statement-breakpoint
ALTER TABLE "case_law_isir_attachment_raw_scans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_isir_attachment_raw_scans" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_isir_attachment_raw_scans"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_attachment_raw_scans" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_attachment_raw_scans" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "case_law_isir_attachment_raw_scans" TO "stella_ingestion";
