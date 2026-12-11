SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- One write of one document version to its linked file, recorded before the
-- upload so a crash leaves a record. Cascades with the link, the version, the
-- matter and the organization; the writing member clears to null. The entity
-- feature gate columns, checks and policies are completed by the
-- entity_feature_gate_registry migration that follows.
CREATE TABLE "sharepoint_push_attempts" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"entity_feature_organization_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"entity_version_id" uuid NOT NULL,
	"base_etag" text NOT NULL,
	"status" text DEFAULT 'started' NOT NULL,
	"actor_user_id" text,
	"pushed_etag" text,
	"pushed_ctag" text,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sharepoint_push_attempts_status_check" CHECK ("status" IN ('started', 'committed', 'refused')),
	CONSTRAINT "sharepoint_push_attempts_error_code_check" CHECK ("error_code" IN ('remote_changed', 'remote_locked', 'remote_unavailable', 'access_denied', 'quota_exceeded', 'reconnect_required', 'throttled', 'upstream')),
	CONSTRAINT "sharepoint_push_attempts_status_fields_check" CHECK (("status" = 'started' AND "pushed_etag" IS NULL AND "pushed_ctag" IS NULL AND "error_code" IS NULL) OR ("status" = 'committed' AND "pushed_etag" IS NOT NULL AND "error_code" IS NULL) OR ("status" = 'refused' AND "error_code" IS NOT NULL AND "pushed_etag" IS NULL AND "pushed_ctag" IS NULL) OR ("status" NOT IN ('started', 'committed', 'refused')))
);--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_link_id_sharepoint_file_links_id_fkey" FOREIGN KEY ("link_id") REFERENCES "sharepoint_file_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ADD CONSTRAINT "sharepoint_push_attempts_entity_version_fk" FOREIGN KEY ("entity_version_id") REFERENCES "entity_versions"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "sharepoint_push_attempts_link_version_uidx" ON "sharepoint_push_attempts" ("link_id","entity_version_id");--> statement-breakpoint
CREATE INDEX "sharepoint_push_attempts_workspace_organization_idx" ON "sharepoint_push_attempts" ("workspace_id","organization_id");--> statement-breakpoint
CREATE INDEX "sharepoint_push_attempts_entity_version_idx" ON "sharepoint_push_attempts" ("entity_version_id");--> statement-breakpoint
CREATE INDEX "sharepoint_push_attempts_actor_user_idx" ON "sharepoint_push_attempts" ("actor_user_id");--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sharepoint_push_attempts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sharepoint_push_attempts" TO stella;--> statement-breakpoint
CREATE POLICY "sharepoint_push_attempts_workspace_select" ON "sharepoint_push_attempts" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
CREATE POLICY "sharepoint_push_attempts_workspace_insert" ON "sharepoint_push_attempts" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
CREATE POLICY "sharepoint_push_attempts_workspace_update" ON "sharepoint_push_attempts" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
CREATE POLICY "sharepoint_push_attempts_workspace_delete" ON "sharepoint_push_attempts" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
