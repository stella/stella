SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "case_law_visibility_revision" (
  "id" smallint PRIMARY KEY,
  "revision" bigint DEFAULT 0 NOT NULL,
  CONSTRAINT "case_law_visibility_revision_singleton" CHECK ("id" = 1),
  CONSTRAINT "case_law_visibility_revision_nonnegative" CHECK ("revision" >= 0)
);--> statement-breakpoint
INSERT INTO "case_law_visibility_revision" ("id", "revision") VALUES (1, 0);--> statement-breakpoint

ALTER TABLE "case_law_visibility_revision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "case_law_visibility_revision" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "case_law_visibility_revision_owner_access" ON "case_law_visibility_revision"
  FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_visibility_revision'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_visibility_revision'::regclass));--> statement-breakpoint
CREATE POLICY "case_law_ingestion_access" ON "case_law_visibility_revision"
  FOR ALL TO stella_ingestion USING (true) WITH CHECK (true);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_visibility_revision" FROM PUBLIC;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "case_law_visibility_revision" FROM stella;--> statement-breakpoint
GRANT SELECT ON TABLE "case_law_visibility_revision" TO stella_ingestion;--> statement-breakpoint
GRANT UPDATE ("revision") ON TABLE "case_law_visibility_revision" TO stella_ingestion;
