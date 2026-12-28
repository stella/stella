SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The citation style a member picked for themselves in one organization. No row
-- follows the organization's own style.
CREATE TABLE "citation_style_user_choices" (
  "organization_id" varchar(128) NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "style" text NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("organization_id", "user_id")
);--> statement-breakpoint
CREATE INDEX "citation_style_user_choices_user_idx" ON "citation_style_user_choices" ("user_id");--> statement-breakpoint
ALTER TABLE "citation_style_user_choices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "citation_style_user_choices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "citation_style_user_choices" TO stella;--> statement-breakpoint
CREATE POLICY "user_select" ON "citation_style_user_choices" FOR SELECT TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_insert" ON "citation_style_user_choices" FOR INSERT TO stella WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_update" ON "citation_style_user_choices" FOR UPDATE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true))) WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "user_delete" ON "citation_style_user_choices" FOR DELETE TO stella USING (organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "account_erasure_owner_select" ON "citation_style_user_choices" FOR SELECT TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.citation_style_user_choices'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);--> statement-breakpoint
CREATE POLICY "account_erasure_owner_delete" ON "citation_style_user_choices" FOR DELETE TO PUBLIC USING (
  current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.citation_style_user_choices'::regclass)
  AND user_id = nullif(current_setting('app.account_erasure_user_id', true), '')
);
