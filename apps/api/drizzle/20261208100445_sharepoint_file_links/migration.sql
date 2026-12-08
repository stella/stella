SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- One matter document imported from one SharePoint drive item, and the remote
-- version the document last took from it. One link per document and one
-- document per item in a matter. Cascades with the document, matter and
-- organization; the synced version and the creating member clear to null.
-- The entity feature gate columns, checks and policies are completed by the
-- entity_feature_gate_registry migration that follows.
CREATE TABLE "sharepoint_file_links" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"drive_id" text NOT NULL,
	"item_id" text NOT NULL,
	"web_url" text NOT NULL,
	"remote_etag" text NOT NULL,
	"remote_content_hash" varchar(64) NOT NULL,
	"synced_version_id" uuid,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sharepoint_file_links_remote_content_hash_check" CHECK ("remote_content_hash" ~ '^[0-9a-f]{64}$')
);--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_synced_version_id_entity_versions_id_fkey" FOREIGN KEY ("synced_version_id") REFERENCES "entity_versions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ADD CONSTRAINT "sharepoint_file_links_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "sharepoint_file_links_entity_uidx" ON "sharepoint_file_links" ("entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sharepoint_file_links_item_uidx" ON "sharepoint_file_links" ("workspace_id","drive_id","item_id");--> statement-breakpoint
CREATE INDEX "sharepoint_file_links_workspace_organization_idx" ON "sharepoint_file_links" ("workspace_id","organization_id");--> statement-breakpoint
CREATE INDEX "sharepoint_file_links_synced_version_idx" ON "sharepoint_file_links" ("synced_version_id");--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sharepoint_file_links" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sharepoint_file_links" TO stella;--> statement-breakpoint
CREATE POLICY "sharepoint_file_links_workspace_select" ON "sharepoint_file_links" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
CREATE POLICY "sharepoint_file_links_workspace_insert" ON "sharepoint_file_links" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
CREATE POLICY "sharepoint_file_links_workspace_update" ON "sharepoint_file_links" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
CREATE POLICY "sharepoint_file_links_workspace_delete" ON "sharepoint_file_links" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
