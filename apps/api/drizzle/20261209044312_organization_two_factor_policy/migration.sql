SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- An organization's two-factor policy, additive: no row means two-factor is
-- optional, which is every organization today.
CREATE TABLE "organization_two_factor_policy" (
  "organization_id" text PRIMARY KEY NOT NULL,
  "requirement" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "org_two_factor_policy_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "organization_two_factor_policy_requirement_check" CHECK ("requirement" IN ('optional', 'required'))
);--> statement-breakpoint

-- The session each app grant was last authorized from, so a token refreshed
-- after that browser session expired is still decided by it. Nullable and
-- without a default: no row is rewritten.
ALTER TABLE "oauth_consent" ADD COLUMN "granting_session_id" text;--> statement-breakpoint

-- Only the owner connection the auth layer uses reaches the policy; the
-- request role reads and writes no row.
ALTER TABLE "organization_two_factor_policy" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_two_factor_policy" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "organization_two_factor_policy_owner_access" ON "organization_two_factor_policy" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_two_factor_policy'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_two_factor_policy'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "organization_two_factor_policy"
  AS PERMISSIVE FOR ALL TO "stella"
  USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "organization_two_factor_policy" FROM stella;
