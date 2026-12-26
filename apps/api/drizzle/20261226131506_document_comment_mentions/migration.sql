-- People named in document comments: one new table, a place on each open edit
-- for the people its unsaved comments name, the comment a notification points
-- at, and one more kind of owed work. Additive.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "document_comment_mentions" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"property_id" uuid NOT NULL,
	"comment_para_id" varchar(8) NOT NULL,
	"comment_date" text,
	"user_id" text NOT NULL,
	"author_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_comment_mentions_person_key" UNIQUE NULLS NOT DISTINCT("entity_id","property_id","comment_para_id","comment_date","user_id"),
	CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
	CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending')
);--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ADD CONSTRAINT "document_comment_mentions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ADD CONSTRAINT "document_comment_mentions_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ADD CONSTRAINT "document_comment_mentions_entity_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ADD CONSTRAINT "document_comment_mentions_property_fk" FOREIGN KEY ("property_id","workspace_id") REFERENCES "properties"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "document_comment_mentions_workspace_idx" ON "document_comment_mentions" ("workspace_id");--> statement-breakpoint
CREATE INDEX "document_comment_mentions_property_idx" ON "document_comment_mentions" ("property_id");--> statement-breakpoint
CREATE INDEX "document_comment_mentions_user_idx" ON "document_comment_mentions" ("user_id");--> statement-breakpoint
CREATE INDEX "document_comment_mentions_author_idx" ON "document_comment_mentions" ("author_id");--> statement-breakpoint
ALTER TABLE "document_comment_mentions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "document_comment_mentions" FROM stella;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."document_comment_mentions" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."document_comment_mentions" AS RESTRICTIVE FOR ALL TO "stella" USING (("document_comment_mentions"."entity_feature_gate" = 'open' OR ("document_comment_mentions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')))) WITH CHECK (("document_comment_mentions"."entity_feature_gate" = 'open' OR ("document_comment_mentions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "document_comment_mentions" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
CREATE POLICY "workspace_insert" ON "document_comment_mentions" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
CREATE POLICY "workspace_update" ON "document_comment_mentions" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
CREATE POLICY "workspace_delete" ON "document_comment_mentions" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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
ALTER TABLE "desktop_edit_sessions" ADD COLUMN "comment_mention_intents" jsonb;--> statement-breakpoint
ALTER TABLE "folio_collab_rooms" ADD COLUMN "comment_mention_intents" jsonb;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "document_comment" jsonb;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts document_comment_mention; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention', 'task_comment', 'document_comment_mention')) NOT VALID;
