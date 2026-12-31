-- What a member lets an agent on their computers do without asking.
-- Additive: a new table with per user+org row security.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_agent_permissions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"user_id" text NOT NULL,
	"harness" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_key" varchar(512) NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "chat_agent_permissions_subject_key" UNIQUE ("organization_id", "user_id", "harness", "subject_type", "subject_key"),
	CONSTRAINT "chat_agent_permissions_harness_check" CHECK ("chat_agent_permissions"."harness" IN ('codex', 'claude-code', 'antigravity')),
	CONSTRAINT "chat_agent_permissions_subject_check" CHECK ("chat_agent_permissions"."subject_type" = 'web_search' AND "chat_agent_permissions"."subject_key" = '')
);
--> statement-breakpoint
ALTER TABLE "chat_agent_permissions" ADD CONSTRAINT "chat_agent_permissions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_agent_permissions" ADD CONSTRAINT "chat_agent_permissions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_agent_permissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_agent_permissions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "chat_agent_permissions" TO stella;--> statement-breakpoint
CREATE POLICY "chat_agent_permission_owner" ON "chat_agent_permissions" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_agent_permissions'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_agent_permissions'::regclass));--> statement-breakpoint
CREATE POLICY "chat_agent_permission_select" ON "chat_agent_permissions" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND user_id =
  (SELECT current_setting(
    'app.user_id', true
  ))
));--> statement-breakpoint
CREATE POLICY "chat_agent_permission_insert" ON "chat_agent_permissions" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND user_id =
  (SELECT current_setting(
    'app.user_id', true
  ))
));--> statement-breakpoint
CREATE POLICY "chat_agent_permission_delete" ON "chat_agent_permissions" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND user_id =
  (SELECT current_setting(
    'app.user_id', true
  ))
));--> statement-breakpoint
CREATE POLICY "chat_agent_permission_no_update" ON "chat_agent_permissions" AS RESTRICTIVE FOR UPDATE TO "stella" USING (false);
