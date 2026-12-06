SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Where an owned AI action's stored result was produced: the member's
-- computer or stella's cloud. Metadata only, append-only, written by
-- recordAIExecution beside the result. A record lives as long as its subject
-- (the subject's deletion clears its link); one whose subject is gone is swept
-- after the retention window. Cascades with the organization and the matter.
CREATE TABLE "ai_execution_records" (
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid,
	"action_kind" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"chat_thread_id" uuid,
	"target" text NOT NULL,
	"harness" text,
	"model" text NOT NULL,
	"desktop_id" text,
	"run_id" text,
	"fallback_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_execution_records_target_check" CHECK ("target" IN ('desktop', 'cloud')),
	CONSTRAINT "ai_execution_records_chat_thread_check" CHECK ("chat_thread_id" IS NULL OR ("subject_type" = 'chat_thread' AND "chat_thread_id"::text = "subject_id")),
	CONSTRAINT "ai_execution_records_target_fields_check" CHECK ((
        ("target" = 'desktop'
          AND "harness" IS NOT NULL
          AND "desktop_id" IS NOT NULL
          AND "run_id" IS NOT NULL
          AND "fallback_reason" IS NULL)
        OR ("target" = 'cloud'
          AND "harness" IS NULL
          AND "desktop_id" IS NULL
          AND "run_id" IS NULL
          AND "fallback_reason" IS NOT NULL)
      ))
);--> statement-breakpoint
ALTER TABLE "ai_execution_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_execution_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "ai_execution_records" TO stella;--> statement-breakpoint
CREATE INDEX "ai_execution_records_subject_idx" ON "ai_execution_records" ("organization_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "ai_execution_records_workspace_idx" ON "ai_execution_records" ("workspace_id");--> statement-breakpoint
CREATE INDEX "ai_execution_records_org_created_idx" ON "ai_execution_records" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_execution_records_chat_thread_idx" ON "ai_execution_records" ("chat_thread_id");--> statement-breakpoint
CREATE INDEX "ai_execution_records_unlinked_created_idx" ON "ai_execution_records" ("created_at") WHERE "chat_thread_id" IS NULL;--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_chat_thread_id_chat_threads_id_fkey" FOREIGN KEY ("chat_thread_id") REFERENCES "chat_threads"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_execution_records" ADD CONSTRAINT "ai_execution_records_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "ai_execution_records_owner" ON "ai_execution_records" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.ai_execution_records'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.ai_execution_records'::regclass));--> statement-breakpoint
CREATE POLICY "ai_execution_records_scope_select" ON "ai_execution_records" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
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
END)
));--> statement-breakpoint
CREATE POLICY "ai_execution_records_scope_insert" ON "ai_execution_records" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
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
END)
));--> statement-breakpoint
CREATE POLICY "ai_execution_records_scope_update" ON "ai_execution_records" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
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
END)
));--> statement-breakpoint
CREATE POLICY "ai_execution_records_scope_delete" ON "ai_execution_records" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )) AND
  (workspace_id IS NULL OR CASE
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
END)
));
