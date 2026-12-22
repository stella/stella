SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
CREATE TABLE "clipboard_pin_envelopes" (
  "organization_id" varchar(128) NOT NULL REFERENCES "organization"("id") ON DELETE cascade,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
  "ciphertext" bytea NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "clipboard_pin_envelopes_organization_id_user_id_pk" PRIMARY KEY ("organization_id", "user_id"),
  CONSTRAINT "clipboard_pin_envelopes_size" CHECK (octet_length("ciphertext") BETWEEN 29 AND 65536)
);--> statement-breakpoint
-- Account deletion and the user foreign key's cascade find rows by user.
CREATE INDEX "clipboard_pin_envelopes_user_idx" ON "clipboard_pin_envelopes" USING btree ("user_id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "clipboard_pin_envelopes" TO stella;--> statement-breakpoint
ALTER TABLE "clipboard_pin_envelopes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "clipboard_pin_envelopes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Each policy pins both the signed-in user and the active organization: the
-- snapshot belongs only to that member. UPDATE checks the resulting row too, so a
-- row cannot move to another user or organization.
CREATE POLICY "user_select" ON "clipboard_pin_envelopes" AS PERMISSIVE FOR SELECT TO stella
  USING (user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "user_insert" ON "clipboard_pin_envelopes" AS PERMISSIVE FOR INSERT TO stella
  WITH CHECK (user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "user_update" ON "clipboard_pin_envelopes" AS PERMISSIVE FOR UPDATE TO stella
  USING (user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true)))
  WITH CHECK (user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "user_delete" ON "clipboard_pin_envelopes" AS PERMISSIVE FOR DELETE TO stella
  USING (user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
-- Row security is forced, so the owning role (member removal, account
-- deletion, the review reset) is admitted by name; the app role never is.
CREATE POLICY "clipboard_pin_envelopes_owner" ON "clipboard_pin_envelopes" FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.clipboard_pin_envelopes'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.clipboard_pin_envelopes'::regclass));
