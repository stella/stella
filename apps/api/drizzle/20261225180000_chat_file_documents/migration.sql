SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Where a chat's file was saved: one document per file and matter. The table
-- is new, so its keys are checked against no rows.
CREATE TABLE "chat_file_documents" (
  "user_file_id" uuid NOT NULL,
  "workspace_id" uuid NOT NULL,
  "entity_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chat_file_documents_pk" PRIMARY KEY ("user_file_id","workspace_id")
);--> statement-breakpoint
CREATE INDEX "chat_file_documents_entity_idx" ON "chat_file_documents" ("entity_id","workspace_id");--> statement-breakpoint
CREATE INDEX "chat_file_documents_workspace_idx" ON "chat_file_documents" ("workspace_id");--> statement-breakpoint
ALTER TABLE "chat_file_documents" ADD CONSTRAINT "chat_file_documents_user_file_id_user_files_id_fkey" FOREIGN KEY ("user_file_id") REFERENCES "user_files"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_file_documents" ADD CONSTRAINT "chat_file_documents_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_file_documents" ADD CONSTRAINT "chat_file_documents_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_file_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_file_documents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "chat_file_documents" TO stella;--> statement-breakpoint
CREATE POLICY "chat_file_documents_owner" ON "chat_file_documents" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_file_documents'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_file_documents'::regclass));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "chat_file_documents" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
END);--> statement-breakpoint
CREATE POLICY "workspace_insert" ON "chat_file_documents" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
END);--> statement-breakpoint
CREATE POLICY "workspace_update" ON "chat_file_documents" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
END);--> statement-breakpoint
CREATE POLICY "workspace_delete" ON "chat_file_documents" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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
END);
