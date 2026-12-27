-- What one person did with one Inbox row: put it off, saw it, passed it on.
-- One new table. Additive.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "inbox_item_marks" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid,
	"user_id" text NOT NULL,
	"entity_id" uuid,
	"signal_id" uuid,
	"later_until" date,
	"seen_at" timestamp with time zone,
	"passed_on_at" timestamp with time zone,
	"passed_on_to" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_item_marks_user_entity_unq" UNIQUE("user_id","entity_id"),
	CONSTRAINT "inbox_item_marks_user_signal_unq" UNIQUE("user_id","signal_id"),
	CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
	CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending'),
	CONSTRAINT "inbox_item_marks_one_item_check" CHECK (num_nonnulls("entity_id", "signal_id") = 1),
	CONSTRAINT "inbox_item_marks_entity_workspace_check" CHECK ("entity_id" IS NULL OR "workspace_id" IS NOT NULL),
	CONSTRAINT "inbox_item_marks_passed_on_check" CHECK ("passed_on_to" IS NULL OR "passed_on_at" IS NOT NULL)
);--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "inbox_item_marks" TO "stella";--> statement-breakpoint
CREATE INDEX "inbox_item_marks_workspace_idx" ON "inbox_item_marks" ("workspace_id");--> statement-breakpoint
CREATE INDEX "inbox_item_marks_entity_idx" ON "inbox_item_marks" ("entity_id");--> statement-breakpoint
CREATE INDEX "inbox_item_marks_signal_idx" ON "inbox_item_marks" ("signal_id");--> statement-breakpoint
CREATE INDEX "inbox_item_marks_passed_on_to_idx" ON "inbox_item_marks" ("passed_on_to");--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_passed_on_to_user_id_fkey" FOREIGN KEY ("passed_on_to") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_entity_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbox_item_marks" ADD CONSTRAINT "inbox_item_marks_signal_fk" FOREIGN KEY ("signal_id","organization_id") REFERENCES "signals"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "account_erasure_owner_select" ON "inbox_item_marks" AS PERMISSIVE FOR SELECT TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.inbox_item_marks'::regclass)
    AND nullif(current_setting('app.account_erasure_user_id', true), '') IS NOT NULL);--> statement-breakpoint
CREATE POLICY "account_erasure_owner_delete" ON "inbox_item_marks" AS PERMISSIVE FOR DELETE TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.inbox_item_marks'::regclass)
    AND user_id = nullif(current_setting('app.account_erasure_user_id', true), ''));--> statement-breakpoint
CREATE POLICY "account_erasure_owner_update" ON "inbox_item_marks" AS PERMISSIVE FOR UPDATE TO PUBLIC USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.inbox_item_marks'::regclass)
    AND passed_on_to = nullif(current_setting('app.account_erasure_user_id', true), '')) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.inbox_item_marks'::regclass)
    AND passed_on_to IS NULL);--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."inbox_item_marks" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."inbox_item_marks" AS RESTRICTIVE FOR ALL TO "stella" USING (("inbox_item_marks"."entity_feature_gate" = 'open' OR ("inbox_item_marks"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("inbox_item_marks"."entity_feature_workspace_ids" = '{}'::uuid[] OR "inbox_item_marks"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces))) WITH CHECK (("inbox_item_marks"."entity_feature_gate" = 'open' OR ("inbox_item_marks"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))) AND ("inbox_item_marks"."entity_feature_workspace_ids" = '{}'::uuid[] OR "inbox_item_marks"."entity_feature_workspace_ids" <@ (SELECT coalesce(nullif(current_setting('app.workspace_ids', true), '')::uuid[], '{}'::uuid[]) || coalesce(array_agg(authorized_workspace_id), '{}'::uuid[]) FROM public.stella_authorized_workspaces)));--> statement-breakpoint
CREATE POLICY "inbox_item_marks_select" ON "inbox_item_marks" AS PERMISSIVE FOR SELECT TO "stella" USING ((
  organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))
  AND (workspace_id IS NULL OR CASE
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
  AND (user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) OR passed_on_to = (SELECT current_setting(
    'app.user_id', true
  )))
));--> statement-breakpoint
CREATE POLICY "inbox_item_marks_insert" ON "inbox_item_marks" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  (user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))) AND (workspace_id IS NULL OR CASE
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
CREATE POLICY "inbox_item_marks_update" ON "inbox_item_marks" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
  (user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))) AND (workspace_id IS NULL OR CASE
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
)) WITH CHECK ((
  (user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))) AND (workspace_id IS NULL OR CASE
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
CREATE POLICY "inbox_item_marks_delete" ON "inbox_item_marks" AS PERMISSIVE FOR DELETE TO "stella" USING ((
  (user_id =
  (SELECT current_setting(
    'app.user_id', true
  )) AND organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  ))) AND (workspace_id IS NULL OR CASE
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
