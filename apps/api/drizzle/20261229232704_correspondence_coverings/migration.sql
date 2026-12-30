-- What a forwarder sent with an original: one new table that links the two
-- records of one delivery. Additive.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "correspondence_coverings" (
  "entity_feature_gate" text DEFAULT 'pending' NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "workspace_id" uuid NOT NULL,
  "covering_id" uuid PRIMARY KEY NOT NULL,
  "original_id" uuid NOT NULL,
  CONSTRAINT "correspondence_coverings_distinct_check" CHECK ("covering_id" <> "original_id"),
  CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
  CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending'),
  CONSTRAINT "correspondence_coverings_workspace_organization_fk" FOREIGN KEY ("workspace_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE cascade,
  CONSTRAINT "correspondence_coverings_covering_workspace_fk" FOREIGN KEY ("covering_id", "workspace_id") REFERENCES "correspondence"("id", "workspace_id") ON DELETE cascade,
  CONSTRAINT "correspondence_coverings_original_workspace_fk" FOREIGN KEY ("original_id", "workspace_id") REFERENCES "correspondence"("id", "workspace_id") ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX "correspondence_coverings_ws_original_idx" ON "correspondence_coverings" ("workspace_id", "original_id", "covering_id");--> statement-breakpoint
ALTER TABLE "correspondence_coverings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "correspondence_coverings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."correspondence_coverings" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."correspondence_coverings" AS RESTRICTIVE FOR ALL TO "stella" USING (("correspondence_coverings"."entity_feature_gate" = 'open' OR ("correspondence_coverings"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')))) WITH CHECK (("correspondence_coverings"."entity_feature_gate" = 'open' OR ("correspondence_coverings"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))));--> statement-breakpoint
CREATE POLICY "review_reset_owner_select" ON "public"."correspondence_coverings" AS PERMISSIVE FOR SELECT TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_coverings'::regclass) AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), ''));--> statement-breakpoint
CREATE POLICY "review_reset_owner_delete" ON "public"."correspondence_coverings" AS PERMISSIVE FOR DELETE TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_coverings'::regclass) AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), ''));--> statement-breakpoint
CREATE POLICY "correspondence_coverings_workspace_select" ON "public"."correspondence_coverings" AS PERMISSIVE FOR SELECT TO "stella" USING (( CASE WHEN workspace_id = ANY( COALESCE( NULLIF( (SELECT pg_catalog.current_setting( 'app.workspace_ids', true )), '' )::uuid[], ARRAY[]::uuid[] ) ) THEN true ELSE workspace_id IN ( SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw ) END AND organization_id = (SELECT current_setting( 'app.organization_id', true )) ));--> statement-breakpoint
CREATE POLICY "correspondence_coverings_workspace_insert" ON "public"."correspondence_coverings" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (( CASE WHEN workspace_id = ANY( COALESCE( NULLIF( (SELECT pg_catalog.current_setting( 'app.workspace_ids', true )), '' )::uuid[], ARRAY[]::uuid[] ) ) THEN true ELSE workspace_id IN ( SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw ) END AND organization_id = (SELECT current_setting( 'app.organization_id', true )) ));--> statement-breakpoint
CREATE POLICY "correspondence_coverings_workspace_update" ON "public"."correspondence_coverings" AS PERMISSIVE FOR UPDATE TO "stella" USING (( CASE WHEN workspace_id = ANY( COALESCE( NULLIF( (SELECT pg_catalog.current_setting( 'app.workspace_ids', true )), '' )::uuid[], ARRAY[]::uuid[] ) ) THEN true ELSE workspace_id IN ( SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw ) END AND organization_id = (SELECT current_setting( 'app.organization_id', true )) ));--> statement-breakpoint
CREATE POLICY "correspondence_coverings_workspace_delete" ON "public"."correspondence_coverings" AS PERMISSIVE FOR DELETE TO "stella" USING (( CASE WHEN workspace_id = ANY( COALESCE( NULLIF( (SELECT pg_catalog.current_setting( 'app.workspace_ids', true )), '' )::uuid[], ARRAY[]::uuid[] ) ) THEN true ELSE workspace_id IN ( SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw ) END AND organization_id = (SELECT current_setting( 'app.organization_id', true )) ));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "correspondence_coverings" TO stella;
