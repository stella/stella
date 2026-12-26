-- A notification about a comment names it, is deleted with it, and is hidden
-- while the comment's own item is. Rows filed before this keep NULL. The index
-- is built concurrently by its online entry, which also validates the foreign
-- key; until then, writing or deleting a comment scans notifications once.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "comment_id" uuid;--> statement-breakpoint
-- No stored row names a comment, so 'open' is the gate of each. The default
-- answers for them without a rewrite, and for the rows running tasks file until
-- the registry migration installs the trigger that derives the gate.
ALTER TABLE "notifications" ADD COLUMN "entity_feature_gate" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_comment_id_comments_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "comments"("id") ON DELETE CASCADE NOT VALID;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."notifications" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."notifications" AS RESTRICTIVE FOR ALL TO "stella" USING (("notifications"."entity_feature_gate" = 'open' OR ("notifications"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("notifications"."entity_feature_workspace_ids" = '{}'::uuid[] OR "notifications"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces))) WITH CHECK (("notifications"."entity_feature_gate" = 'open' OR ("notifications"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("notifications"."entity_feature_workspace_ids" = '{}'::uuid[] OR "notifications"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces)));
