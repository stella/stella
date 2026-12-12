SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- A refused or overtaken push of one document version to its linked file,
-- kept until a member resolves it. At most one open row per link and local
-- version. Cascades with the link, the document, its versions, the matter and
-- the organization; the member clears to null. The entity feature gate
-- columns, checks and policies are completed by the
-- entity_feature_gate_registry migration that follows.
CREATE TABLE "sharepoint_sync_conflicts" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"entity_feature_organization_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"local_version_id" uuid NOT NULL,
	"remote_version_id" uuid,
	"user_id" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sharepoint_sync_conflicts_reason_check" CHECK ("reason" IN ('remote_changed', 'remote_locked')),
	CONSTRAINT "sharepoint_sync_conflicts_status_check" CHECK ("status" IN ('open', 'resolved')),
	CONSTRAINT "sharepoint_sync_conflicts_resolution_check" CHECK ("resolution" IN ('compared', 'kept_both', 'dismissed', 'pushed')),
	CONSTRAINT "sharepoint_sync_conflicts_status_fields_check" CHECK (("status" = 'open' AND "resolution" IS NULL) OR ("status" = 'resolved' AND "resolution" IS NOT NULL) OR ("status" NOT IN ('open', 'resolved'))),
	CONSTRAINT "sharepoint_sync_conflicts_reason_fields_check" CHECK (("reason" = 'remote_changed') OR ("reason" = 'remote_locked' AND "remote_version_id" IS NULL) OR ("reason" NOT IN ('remote_changed', 'remote_locked')))
);--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_link_id_sharepoint_file_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "sharepoint_file_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_local_version_fk" FOREIGN KEY ("local_version_id") REFERENCES "entity_versions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ADD CONSTRAINT "sharepoint_sync_conflicts_remote_version_fk" FOREIGN KEY ("remote_version_id") REFERENCES "entity_versions"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "sharepoint_sync_conflicts_open_link_version_uidx" ON "sharepoint_sync_conflicts" ("link_id","local_version_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_link_status_idx" ON "sharepoint_sync_conflicts" ("link_id","status");--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_workspace_entity_status_idx" ON "sharepoint_sync_conflicts" ("workspace_id","entity_id","status");--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_workspace_organization_idx" ON "sharepoint_sync_conflicts" ("workspace_id","organization_id");--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_local_version_idx" ON "sharepoint_sync_conflicts" ("local_version_id");--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_remote_version_idx" ON "sharepoint_sync_conflicts" ("remote_version_id");--> statement-breakpoint
CREATE INDEX "sharepoint_sync_conflicts_user_idx" ON "sharepoint_sync_conflicts" ("user_id");--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sharepoint_sync_conflicts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sharepoint_sync_conflicts" TO stella;--> statement-breakpoint
CREATE POLICY "sharepoint_sync_conflicts_workspace_select" ON "sharepoint_sync_conflicts" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
CREATE POLICY "sharepoint_sync_conflicts_workspace_insert" ON "sharepoint_sync_conflicts" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
CREATE POLICY "sharepoint_sync_conflicts_workspace_update" ON "sharepoint_sync_conflicts" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
CREATE POLICY "sharepoint_sync_conflicts_workspace_delete" ON "sharepoint_sync_conflicts" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
));
