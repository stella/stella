SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "owed_work" (
  "kind" text NOT NULL,
  "source_id" uuid NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "payload" jsonb NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "run_at" timestamp with time zone NOT NULL,
  "keep_until" timestamp with time zone,
  CONSTRAINT "owed_work_pk" PRIMARY KEY ("kind", "source_id"),
  CONSTRAINT "owed_work_kind_check" CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned')),
  CONSTRAINT "owed_work_attempts_check" CHECK ("attempts" >= 0),
  CONSTRAINT "owed_work_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX "owed_work_turn_idx" ON "owed_work" ("organization_id", "run_at", "kind", "source_id");--> statement-breakpoint
CREATE INDEX "owed_work_run_at_idx" ON "owed_work" ("run_at");--> statement-breakpoint
CREATE INDEX "owed_work_keep_until_idx" ON "owed_work" ("keep_until") WHERE "keep_until" IS NOT NULL;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "owed_work" FROM stella;--> statement-breakpoint
GRANT INSERT ON TABLE "owed_work" TO stella;--> statement-breakpoint
ALTER TABLE "owed_work" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "owed_work" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "owed_work_owner" ON "owed_work" FOR ALL TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.owed_work'::regclass))
 WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.owed_work'::regclass));--> statement-breakpoint
CREATE POLICY "owed_work_insert" ON "owed_work" FOR INSERT TO "stella" WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));
