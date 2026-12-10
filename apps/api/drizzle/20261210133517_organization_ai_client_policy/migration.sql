SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- Who in an organization may connect AI assistants, additive: no row means
-- every member may, which is every organization today.
CREATE TABLE "organization_ai_client_policy" (
  "organization_id" text PRIMARY KEY NOT NULL,
  "mode" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "org_ai_client_policy_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "organization_ai_client_policy_mode_check" CHECK ("mode" IN ('all_members', 'allowed_members'))
);--> statement-breakpoint

-- A constant default gives existing memberships no allowance without a row
-- rewrite; the allowance only matters once an organization restricts it.
ALTER TABLE "member" ADD COLUMN "ai_client_access" boolean DEFAULT false NOT NULL;--> statement-breakpoint

-- Only the owner connection the auth layer uses reaches the policy; the
-- request role reads and writes no row.
ALTER TABLE "organization_ai_client_policy" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_ai_client_policy" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "organization_ai_client_policy_owner_access" ON "organization_ai_client_policy" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_ai_client_policy'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_ai_client_policy'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "organization_ai_client_policy"
  AS PERMISSIVE FOR ALL TO "stella"
  USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "organization_ai_client_policy" FROM stella;
