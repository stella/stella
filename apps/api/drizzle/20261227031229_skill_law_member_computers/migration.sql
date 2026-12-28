SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Whether a member's computer may write an organization's law suggestions. No
-- row: the member was never asked.
CREATE TABLE "agent_skill_law_member_settings" (
  "organization_id" varchar(128) NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "answer" text NOT NULL,
  "answered_at" timestamptz NOT NULL,
  "paused_until" timestamptz,
  "last_run_at" timestamptz,
  "running_run_id" uuid,
  "running_until" timestamptz,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("organization_id", "user_id"),
  CONSTRAINT "agent_skill_law_member_settings_organization_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_law_member_settings_member_fk" FOREIGN KEY ("organization_id", "user_id") REFERENCES "member"("organization_id", "user_id") ON DELETE CASCADE,
  CONSTRAINT "agent_skill_law_member_settings_answer_check" CHECK ("answer" IN ('agreed', 'declined')),
  CONSTRAINT "agent_skill_law_member_settings_running_check" CHECK (("running_run_id" IS NULL) = ("running_until" IS NULL) AND ("running_run_id" IS NULL OR "answer" = 'agreed'))
);--> statement-breakpoint
CREATE INDEX "agent_skill_law_member_settings_user_idx" ON "agent_skill_law_member_settings" ("user_id");--> statement-breakpoint
ALTER TABLE "agent_skill_law_member_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_skill_law_member_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "agent_skill_law_member_settings" TO stella;--> statement-breakpoint
CREATE POLICY "user_select" ON "agent_skill_law_member_settings" FOR SELECT TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_insert" ON "agent_skill_law_member_settings" FOR INSERT TO stella WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_update" ON "agent_skill_law_member_settings" FOR UPDATE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))) WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_delete" ON "agent_skill_law_member_settings" FOR DELETE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "agent_skill_law_member_settings_owner" ON "agent_skill_law_member_settings" FOR ALL TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_member_settings'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_member_settings'::regclass));--> statement-breakpoint

-- Until when a draft waits for a member's computer. Null for every stored row.
-- `agent_skill_law_jobs_waiting_idx` over it is built concurrently after
-- deploy by its online migration entry.
ALTER TABLE "agent_skill_law_jobs" ADD COLUMN "waits_until" timestamptz;
