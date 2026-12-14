SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE ai_memory_user_settings (
  organization_id varchar(128) NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  read_mode text NOT NULL DEFAULT 'on',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id),
  CONSTRAINT ai_memory_user_settings_read_mode_check CHECK (read_mode IN ('on', 'paused'))
);--> statement-breakpoint
ALTER TABLE ai_memory_user_settings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "user_select" ON ai_memory_user_settings FOR SELECT TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_insert" ON ai_memory_user_settings FOR INSERT TO stella WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_update" ON ai_memory_user_settings FOR UPDATE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))) WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_delete" ON ai_memory_user_settings FOR DELETE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "account_erasure_owner_select" ON "ai_memory_user_settings" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.ai_memory_user_settings'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);--> statement-breakpoint
CREATE POLICY "account_erasure_owner_delete" ON "ai_memory_user_settings" FOR DELETE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.ai_memory_user_settings'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_memory_user_settings TO stella;--> statement-breakpoint
ALTER TABLE ai_memory_user_settings FORCE ROW LEVEL SECURITY;
