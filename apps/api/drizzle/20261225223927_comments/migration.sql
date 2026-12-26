-- Comments on tasks and list items, and the people each one names. Additive:
-- two new tables with their row policies. The work a write still owes gains
-- one kind: telling the people a comment names.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "comments" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"body" varchar(10000) NOT NULL,
	"author_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	CONSTRAINT "comments_id_ws_unq" UNIQUE("id","workspace_id"),
	CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
	CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending')
);--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_user_id_fkey" FOREIGN KEY ("author_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_entity_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "comments_entity_id_idx" ON "comments" ("workspace_id","entity_id","id");--> statement-breakpoint
CREATE INDEX "comments_author_idx" ON "comments" ("author_id");--> statement-breakpoint
ALTER TABLE "comments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "comments" TO stella;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."comments" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."comments" AS RESTRICTIVE FOR ALL TO "stella" USING (("comments"."entity_feature_gate" = 'open' OR ("comments"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')))) WITH CHECK (("comments"."entity_feature_gate" = 'open' OR ("comments"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "comments" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
CREATE POLICY "workspace_insert" ON "comments" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
CREATE POLICY "workspace_update" ON "comments" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
CREATE POLICY "workspace_delete" ON "comments" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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
CREATE POLICY "comments_author_insert" ON "comments" AS RESTRICTIVE FOR INSERT TO "stella" WITH CHECK (author_id =
  (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "comments_author_update" ON "comments" AS RESTRICTIVE FOR UPDATE TO "stella" USING (author_id =
  (SELECT current_setting('app.user_id', true))) WITH CHECK (author_id =
  (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE POLICY "comments_author_delete" ON "comments" AS RESTRICTIVE FOR DELETE TO "stella" USING (author_id =
  (SELECT current_setting('app.user_id', true)));--> statement-breakpoint
CREATE TABLE "comment_mentions" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"comment_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"start" integer NOT NULL,
	"end" integer NOT NULL,
	CONSTRAINT "comment_mentions_start_key" UNIQUE("comment_id","start"),
	CONSTRAINT "entity_feature_gate_states_check" CHECK ("entity_feature_gate" IN ('pending', 'open', 'legal-lists', 'missing')),
	CONSTRAINT "entity_feature_gate_ready_check" CHECK ("entity_feature_gate" <> 'pending'),
	CONSTRAINT "comment_mentions_range_check" CHECK ("start" >= 0 AND "end" > "start")
);--> statement-breakpoint
ALTER TABLE "comment_mentions" ADD CONSTRAINT "comment_mentions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "comment_mentions" ADD CONSTRAINT "comment_mentions_comment_fk" FOREIGN KEY ("comment_id","workspace_id") REFERENCES "comments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "comment_mentions_user_idx" ON "comment_mentions" ("user_id");--> statement-breakpoint
CREATE INDEX "comment_mentions_workspace_idx" ON "comment_mentions" ("workspace_id");--> statement-breakpoint
ALTER TABLE "comment_mentions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "comment_mentions" TO stella;--> statement-breakpoint
CREATE POLICY "entity_feature_gate_maintenance" ON "public"."comment_mentions" AS PERMISSIVE FOR ALL TO "stella_entity_gate" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "workspace_entity_feature" ON "public"."comment_mentions" AS RESTRICTIVE FOR ALL TO "stella" USING (("comment_mentions"."entity_feature_gate" = 'open' OR ("comment_mentions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists')))) WITH CHECK (("comment_mentions"."entity_feature_gate" = 'open' OR ("comment_mentions"."entity_feature_gate" = 'legal-lists' AND (SELECT coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb ? 'legal-lists'))));--> statement-breakpoint
CREATE POLICY "workspace_select" ON "comment_mentions" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
CREATE POLICY "workspace_insert" ON "comment_mentions" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
CREATE POLICY "workspace_update" ON "comment_mentions" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
CREATE POLICY "workspace_delete" ON "comment_mentions" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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
CREATE POLICY "comment_mentions_author_insert" ON "comment_mentions" AS RESTRICTIVE FOR INSERT TO "stella" WITH CHECK (EXISTS (
  SELECT 1 FROM public.comments c
  WHERE c.id = comment_id
    AND c.author_id =
      (SELECT current_setting('app.user_id', true))
));--> statement-breakpoint
CREATE POLICY "comment_mentions_author_update" ON "comment_mentions" AS RESTRICTIVE FOR UPDATE TO "stella" USING (EXISTS (
  SELECT 1 FROM public.comments c
  WHERE c.id = comment_id
    AND c.author_id =
      (SELECT current_setting('app.user_id', true))
)) WITH CHECK (EXISTS (
  SELECT 1 FROM public.comments c
  WHERE c.id = comment_id
    AND c.author_id =
      (SELECT current_setting('app.user_id', true))
));--> statement-breakpoint
CREATE POLICY "comment_mentions_author_delete" ON "comment_mentions" AS RESTRICTIVE FOR DELETE TO "stella" USING (EXISTS (
  SELECT 1 FROM public.comments c
  WHERE c.id = comment_id
    AND c.author_id =
      (SELECT current_setting('app.user_id', true))
));--> statement-breakpoint
-- stella-migration-safety: reviewed drop-constraint - the kind check is immediately replaced by a wider NOT VALID check that also accepts task_comment_mention; every existing row still satisfies it, and it is validated online.
-- squawk-ignore ban-drop-constraint
ALTER TABLE "owed_work" DROP CONSTRAINT IF EXISTS "owed_work_kind_check";--> statement-breakpoint
ALTER TABLE "owed_work" ADD CONSTRAINT "owed_work_kind_check"
  CHECK ("kind" IN ('upload_flows', 'version_diff', 'list_comment_mention', 'mcp_token_revocation', 'task_assigned', 'task_comment_mention')) NOT VALID;
