SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Where a member last chose to run their chats in one organization. No row:
-- they never chose.
CREATE TABLE "chat_run_on_user_choices" (
  "organization_id" varchar(128) NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "last_run_on" jsonb NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("organization_id", "user_id")
);--> statement-breakpoint
CREATE INDEX "chat_run_on_user_choices_user_idx" ON "chat_run_on_user_choices" ("user_id");--> statement-breakpoint
ALTER TABLE "chat_run_on_user_choices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_run_on_user_choices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "chat_run_on_user_choices" TO stella;--> statement-breakpoint
CREATE POLICY "user_select" ON "chat_run_on_user_choices" FOR SELECT TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_insert" ON "chat_run_on_user_choices" FOR INSERT TO stella WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_update" ON "chat_run_on_user_choices" FOR UPDATE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))) WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_delete" ON "chat_run_on_user_choices" FOR DELETE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "account_erasure_owner_select" ON "chat_run_on_user_choices" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_run_on_user_choices'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);--> statement-breakpoint
CREATE POLICY "account_erasure_owner_delete" ON "chat_run_on_user_choices" FOR DELETE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_run_on_user_choices'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);
