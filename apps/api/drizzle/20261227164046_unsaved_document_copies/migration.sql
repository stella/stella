SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Text that could not be written into its document, kept beside it for the
-- person who typed it. The table is new, so its keys are checked against no rows.
CREATE TABLE "unsaved_document_copies" (
  "id" uuid PRIMARY KEY NOT NULL,
  "workspace_id" uuid NOT NULL,
  "entity_id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "property_id" uuid NOT NULL,
  "created_by" text NOT NULL,
  "file_name" varchar(256) NOT NULL,
  "revision" integer NOT NULL,
  "format" text NOT NULL,
  "file_id" uuid NOT NULL,
  "size_bytes" integer NOT NULL,
  "sha256_hex" varchar(64) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kept_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "unsaved_document_copies_format_check" CHECK ("format" in ('docx', 'editor-state')),
  CONSTRAINT "unsaved_document_copies_revision_check" CHECK ("revision" > 0),
  CONSTRAINT "unsaved_document_copies_size_check" CHECK ("size_bytes" > 0)
);--> statement-breakpoint
CREATE INDEX "unsaved_document_copies_entity_idx" ON "unsaved_document_copies" ("workspace_id","entity_id","created_by");--> statement-breakpoint
CREATE INDEX "unsaved_document_copies_created_by_idx" ON "unsaved_document_copies" ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "unsaved_document_copies_file_uidx" ON "unsaved_document_copies" ("workspace_id","file_id");--> statement-breakpoint
ALTER TABLE "unsaved_document_copies" ADD CONSTRAINT "unsaved_document_copies_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "unsaved_document_copies" ADD CONSTRAINT "unsaved_document_copies_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "unsaved_document_copies" ADD CONSTRAINT "unsaved_document_copies_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "unsaved_document_copies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unsaved_document_copies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "unsaved_document_copies" TO stella;--> statement-breakpoint
CREATE POLICY "unsaved_document_copies_owner" ON "unsaved_document_copies" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.unsaved_document_copies'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.unsaved_document_copies'::regclass));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "unsaved_document_copies" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
CREATE POLICY "workspace_insert" ON "unsaved_document_copies" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
CREATE POLICY "workspace_update" ON "unsaved_document_copies" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
CREATE POLICY "workspace_delete" ON "unsaved_document_copies" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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
CREATE POLICY "unsaved_document_copies_author_insert" ON "unsaved_document_copies" AS RESTRICTIVE FOR INSERT TO "stella" WITH CHECK (created_by =
  (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "unsaved_document_copies_author_update" ON "unsaved_document_copies" AS RESTRICTIVE FOR UPDATE TO "stella" USING (created_by =
  (SELECT current_setting('app.user_id', true))) WITH CHECK (created_by =
  (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "unsaved_document_copies_author_delete" ON "unsaved_document_copies" AS RESTRICTIVE FOR DELETE TO "stella" USING (created_by =
  (SELECT current_setting('app.user_id', true)));
