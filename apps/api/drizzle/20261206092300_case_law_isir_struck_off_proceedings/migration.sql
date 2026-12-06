-- requires: 20260516000000_case_law_ingestion_role
SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "case_law_isir_struck_off_proceedings" (
  "source_id" uuid NOT NULL REFERENCES "case_law_sources"("id") ON DELETE CASCADE,
  "file_mark" varchar(128) NOT NULL,
  "court_code" varchar(64) NOT NULL,
  "action_id" bigint NOT NULL,
  CONSTRAINT "case_law_isir_struck_off_proceedings_pk"
    PRIMARY KEY ("source_id", "file_mark", "court_code")
);--> statement-breakpoint
ALTER TABLE "case_law_isir_struck_off_proceedings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_isir_struck_off_proceedings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_isir_struck_off_proceedings"
  AS PERMISSIVE FOR ALL TO "stella_ingestion" USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_struck_off_proceedings" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_isir_struck_off_proceedings" FROM "stella";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "case_law_isir_struck_off_proceedings" TO "stella_ingestion";
