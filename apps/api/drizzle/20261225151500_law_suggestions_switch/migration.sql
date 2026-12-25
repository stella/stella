-- requires: 20261217121927_skill_law_proposals
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "law_suggestions_enabled_at" timestamp with time zone;--> statement-breakpoint

CREATE TABLE "agent_skill_law_call_days" (
  "organization_id" varchar(128) PRIMARY KEY,
  "day" date NOT NULL,
  "started_calls" integer NOT NULL,
  CONSTRAINT "agent_skill_law_call_days_started_calls_check" CHECK ("started_calls" > 0),
  CONSTRAINT "agent_skill_law_call_days_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE
);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "agent_skill_law_call_days" FROM stella;--> statement-breakpoint
GRANT SELECT ON TABLE "agent_skill_law_call_days" TO stella;--> statement-breakpoint
ALTER TABLE "agent_skill_law_call_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_skill_law_call_days" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "agent_skill_law_call_days_owner" ON "agent_skill_law_call_days" FOR ALL TO PUBLIC
 USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_call_days'::regclass))
 WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_law_call_days'::regclass));--> statement-breakpoint
CREATE POLICY "agent_skill_law_call_days_select" ON "agent_skill_law_call_days" FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));
