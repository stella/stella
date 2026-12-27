SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- One write of a document to SharePoint that a member started and a worker
-- carries out, with how it ended. Cascades with the document, the matter and
-- the organization; the requesting member clears to null. The entity feature
-- gate columns, checks and policies are completed by the
-- entity_feature_gate_registry migration that follows.
CREATE TABLE "sharepoint_write_runs" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"entity_version_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"drive_id" text,
	"parent_item_id" text,
	"sibling_item_id" text,
	"file_name" text,
	"access_warning_confirmed" boolean DEFAULT false NOT NULL,
	"requested_by" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"outcome" text,
	"error_http_code" integer,
	"error_code" varchar(128),
	"error_message" varchar(1000),
	"error_hint" varchar(1000),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "sharepoint_write_runs_kind_check" CHECK ("kind" IN ('create', 'update')),
	CONSTRAINT "sharepoint_write_runs_status_check" CHECK ("status" IN ('queued', 'running', 'completed', 'refused', 'unknown')),
	CONSTRAINT "sharepoint_write_runs_outcome_check" CHECK ("outcome" IN ('created', 'pushed', 'in_sync', 'superseded')),
	CONSTRAINT "sharepoint_write_runs_kind_fields_check" CHECK (("kind" = 'create' AND "drive_id" IS NOT NULL AND "file_name" IS NOT NULL) OR ("kind" = 'update' AND "drive_id" IS NULL AND "parent_item_id" IS NULL AND "sibling_item_id" IS NULL AND "file_name" IS NULL) OR ("kind" NOT IN ('create', 'update'))),
	CONSTRAINT "sharepoint_write_runs_destination_check" CHECK ("kind" <> 'create' OR pg_catalog.num_nonnulls("parent_item_id", "sibling_item_id") = 1),
	CONSTRAINT "sharepoint_write_runs_status_fields_check" CHECK (("status" = 'queued' AND "started_at" IS NULL AND "heartbeat_at" IS NULL AND "finished_at" IS NULL AND "outcome" IS NULL AND "error_http_code" IS NULL AND "error_code" IS NULL AND "error_message" IS NULL AND "error_hint" IS NULL) OR ("status" = 'running' AND "started_at" IS NOT NULL AND "heartbeat_at" IS NOT NULL AND "finished_at" IS NULL AND "outcome" IS NULL AND "error_http_code" IS NULL AND "error_code" IS NULL AND "error_message" IS NULL AND "error_hint" IS NULL) OR ("status" = 'completed' AND "started_at" IS NOT NULL AND "finished_at" IS NOT NULL AND "outcome" IS NOT NULL AND "error_http_code" IS NULL AND "error_code" IS NULL AND "error_message" IS NULL AND "error_hint" IS NULL) OR ("status" = 'refused' AND "finished_at" IS NOT NULL AND "error_http_code" IS NOT NULL AND "error_message" IS NOT NULL AND "outcome" IS NULL) OR ("status" = 'unknown' AND "started_at" IS NOT NULL AND "finished_at" IS NOT NULL AND "outcome" IS NULL AND "error_http_code" IS NULL AND "error_code" IS NULL AND "error_message" IS NULL AND "error_hint" IS NULL) OR ("status" NOT IN ('queued', 'running', 'completed', 'refused', 'unknown')))
);--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" ADD CONSTRAINT "sharepoint_write_runs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" ADD CONSTRAINT "sharepoint_write_runs_requested_by_user_id_fkey" FOREIGN KEY ("requested_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" ADD CONSTRAINT "sharepoint_write_runs_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" ADD CONSTRAINT "sharepoint_write_runs_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_workspace_organization_idx" ON "sharepoint_write_runs" ("workspace_id","organization_id");--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_entity_workspace_idx" ON "sharepoint_write_runs" ("entity_id","workspace_id");--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_requested_by_idx" ON "sharepoint_write_runs" ("requested_by");--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_queued_idx" ON "sharepoint_write_runs" ("created_at","id") WHERE "status" = 'queued';--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_running_idx" ON "sharepoint_write_runs" ("heartbeat_at","id") WHERE "status" = 'running';--> statement-breakpoint
CREATE INDEX "sharepoint_write_runs_finished_idx" ON "sharepoint_write_runs" ("finished_at","id") WHERE "finished_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sharepoint_write_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sharepoint_write_runs" TO stella;--> statement-breakpoint
CREATE POLICY "sharepoint_write_runs_owner" ON "sharepoint_write_runs" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_write_runs'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_write_runs'::regclass));--> statement-breakpoint
CREATE POLICY "sharepoint_write_runs_workspace_select" ON "sharepoint_write_runs" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
CREATE POLICY "sharepoint_write_runs_workspace_insert" ON "sharepoint_write_runs" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
CREATE POLICY "sharepoint_write_runs_workspace_update" ON "sharepoint_write_runs" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
CREATE POLICY "sharepoint_write_runs_workspace_delete" ON "sharepoint_write_runs" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
