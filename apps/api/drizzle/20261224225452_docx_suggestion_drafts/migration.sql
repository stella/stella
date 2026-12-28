SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The edit session that applied a still pending suggestion, and since when its
-- stored draft holds the text. Both are null for every existing row.
ALTER TABLE "docx_suggestions" ADD COLUMN "edit_session_id" uuid;--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD COLUMN "draft_held_at" timestamp with time zone;--> statement-breakpoint
-- The matters that edit session belongs to; empty for every existing row, which
-- the rule reads as no further matter to open.
ALTER TABLE "docx_suggestions" ADD COLUMN "entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
-- stella-migration-safety: reviewed drop-object - the next statement, in the same transaction, creates the same restrictive policy with one more condition, which every existing row and every row a running older task writes meets through the empty default; the previous release reads and writes under it unchanged
DROP POLICY "workspace_entity_feature" ON "public"."docx_suggestions";--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."docx_suggestions" AS RESTRICTIVE FOR ALL TO "stella" USING (("docx_suggestions"."entity_feature_gate" = 'open' OR ("docx_suggestions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("docx_suggestions"."entity_feature_workspace_ids" = '{}'::uuid[] OR "docx_suggestions"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces))) WITH CHECK (("docx_suggestions"."entity_feature_gate" = 'open' OR ("docx_suggestions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("docx_suggestions"."entity_feature_workspace_ids" = '{}'::uuid[] OR "docx_suggestions"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces)));--> statement-breakpoint
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_edit_session_fk" FOREIGN KEY ("edit_session_id") REFERENCES "desktop_edit_sessions"("id") ON DELETE SET NULL NOT VALID;--> statement-breakpoint

-- A suggestion records its decision exactly when it is decided.
ALTER TABLE "docx_suggestions" ADD CONSTRAINT "docx_suggestions_state_fields_check" CHECK (("status" = 'pending' AND "resolved_at" IS NULL AND "resolved_by_user_id" IS NULL) OR ("status" = 'accepted' AND "resolved_at" IS NOT NULL) OR ("status" = 'rejected' AND "resolved_at" IS NOT NULL) OR ("status" NOT IN ('pending', 'accepted', 'rejected'))) NOT VALID;

-- The index is declared in src/db/schema/docx-suggestions.ts and built
-- concurrently after deploy by
-- src/db/online-migration-entries/indexes-docx-suggestion-drafts.ts.
