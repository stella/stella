SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "waiting_extraction_starts" (
  "id" uuid PRIMARY KEY NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "workspace_id" uuid NOT NULL,
  "requested_by" text NOT NULL,
  "service_tier" text NOT NULL,
  "entity_ids" uuid[],
  "property_ids" uuid[],
  "scope_hash" varchar(64) NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "waiting_extraction_starts_service_tier_check" CHECK ("service_tier" IN ('standard', 'flex', 'batch')),
  CONSTRAINT "waiting_extraction_starts_scope_check" CHECK (("entity_ids" IS NULL OR cardinality("entity_ids") > 0) AND ("property_ids" IS NULL OR cardinality("property_ids") > 0)),
  CONSTRAINT "waiting_extraction_starts_attempts_check" CHECK ("attempts" >= 0)
);--> statement-breakpoint
ALTER TABLE "waiting_extraction_starts" ADD CONSTRAINT "waiting_extraction_starts_requested_by_user_id_fkey" FOREIGN KEY ("requested_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "waiting_extraction_starts" ADD CONSTRAINT "waiting_extraction_starts_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "waiting_extraction_starts_scope_uidx" ON "waiting_extraction_starts" ("workspace_id","requested_by","service_tier","scope_hash");--> statement-breakpoint
CREATE INDEX "waiting_extraction_starts_due_idx" ON "waiting_extraction_starts" ("next_attempt_at","workspace_id");--> statement-breakpoint
CREATE INDEX "waiting_extraction_starts_requested_by_idx" ON "waiting_extraction_starts" ("requested_by");--> statement-breakpoint
ALTER TABLE "waiting_extraction_starts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "waiting_extraction_starts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT ON TABLE "waiting_extraction_starts" TO stella;--> statement-breakpoint
CREATE POLICY "waiting_extraction_starts_owner" ON "waiting_extraction_starts" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.waiting_extraction_starts'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.waiting_extraction_starts'::regclass));--> statement-breakpoint
CREATE POLICY "waiting_extraction_starts_workspace_select" ON "waiting_extraction_starts" AS PERMISSIVE FOR SELECT TO stella USING ((
  CASE
  WHEN workspace_id = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          'app.workspace_ids', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )
  THEN true
  ELSE workspace_id IN (
    SELECT aw.authorized_workspace_id
    FROM public.stella_authorized_workspaces aw
  )
END AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))
));--> statement-breakpoint
CREATE POLICY "waiting_extraction_starts_no_insert" ON "waiting_extraction_starts" AS RESTRICTIVE FOR INSERT TO stella WITH CHECK (false);--> statement-breakpoint
CREATE POLICY "waiting_extraction_starts_no_update" ON "waiting_extraction_starts" AS RESTRICTIVE FOR UPDATE TO stella USING (false);--> statement-breakpoint
CREATE POLICY "waiting_extraction_starts_no_delete" ON "waiting_extraction_starts" AS RESTRICTIVE FOR DELETE TO stella USING (false);
