SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The identity-assertion issuers an organization trusts for auto-connect,
-- additive: no row means auto-connect is off, which is every organization
-- today. An issuer belongs to one organization at most.
CREATE TABLE "organization_trusted_issuer" (
  "id" text PRIMARY KEY NOT NULL,
  "organization_id" text NOT NULL,
  "issuer" text NOT NULL,
  "created_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "org_trusted_issuer_org_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE,
  CONSTRAINT "org_trusted_issuer_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE SET NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "organization_trusted_issuer_issuer_uidx" ON "organization_trusted_issuer" USING btree ("issuer");--> statement-breakpoint
CREATE INDEX "organization_trusted_issuer_organization_id_idx" ON "organization_trusted_issuer" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "organization_trusted_issuer_created_by_idx" ON "organization_trusted_issuer" USING btree ("created_by");--> statement-breakpoint

-- Only the owner connection the auth layer uses reaches the issuers; the
-- request role reads and writes no row.
ALTER TABLE "organization_trusted_issuer" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_trusted_issuer" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "organization_trusted_issuer_owner_access" ON "organization_trusted_issuer" FOR ALL TO public
  USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_trusted_issuer'::regclass))
  WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.organization_trusted_issuer'::regclass));--> statement-breakpoint
CREATE POLICY "auth_no_stella_access" ON "organization_trusted_issuer"
  AS PERMISSIVE FOR ALL TO "stella"
  USING (false) WITH CHECK (false);--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "organization_trusted_issuer" FROM stella;
