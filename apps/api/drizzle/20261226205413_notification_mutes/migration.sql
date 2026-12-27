-- Items a person silenced. Additive: one new table with its row policies,
-- under which only the person reads or changes their own rows.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "notification_mutes" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
	CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending')
);--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD CONSTRAINT "notification_mutes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD CONSTRAINT "notification_mutes_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD CONSTRAINT "notification_mutes_task_fk" FOREIGN KEY ("task_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD CONSTRAINT "notification_mutes_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_mutes_task_user_uidx" ON "notification_mutes" ("task_id","user_id");--> statement-breakpoint
CREATE INDEX "notification_mutes_user_idx" ON "notification_mutes" ("user_id");--> statement-breakpoint
CREATE INDEX "notification_mutes_workspace_idx" ON "notification_mutes" ("organization_id","workspace_id");--> statement-breakpoint
ALTER TABLE "notification_mutes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "notification_mutes" TO stella;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."notification_mutes" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."notification_mutes" AS RESTRICTIVE FOR ALL TO "stella" USING (("notification_mutes"."entity_feature_gate" = 'open' OR ("notification_mutes"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')))) WITH CHECK (("notification_mutes"."entity_feature_gate" = 'open' OR ("notification_mutes"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))));--> statement-breakpoint
CREATE POLICY "notification_mutes_user_select" ON "notification_mutes" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND (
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
)
));--> statement-breakpoint
CREATE POLICY "notification_mutes_user_insert" ON "notification_mutes" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND (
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
)
));--> statement-breakpoint
CREATE POLICY "notification_mutes_user_update" ON "notification_mutes" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND (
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
)
));--> statement-breakpoint
CREATE POLICY "notification_mutes_user_delete" ON "notification_mutes" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND (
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
)
));
