SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
-- Ninety-day usage counts for library items (skills, templates, playbooks,
-- style sets): one row of counts per item and the uses they are derived
-- from. Additive: two new tables only.

CREATE TABLE "library_usage_items" (
  "organization_id" varchar(128) NOT NULL,
  "item_kind" text NOT NULL,
  "item_id" uuid NOT NULL,
  "skill_id" uuid,
  "template_id" uuid,
  "playbook_id" uuid,
  "style_set_id" uuid,
  "uses_90d" integer DEFAULT 0 NOT NULL,
  "people_90d" integer DEFAULT 0 NOT NULL,
  "weekly_uses" integer[] DEFAULT '{0,0,0,0,0,0,0,0,0,0,0,0,0}'::integer[] NOT NULL,
  "window_end_on" date,
  "refresh_due_at" timestamp with time zone,
  "refreshed_at" timestamp with time zone,
  CONSTRAINT "library_usage_items_pkey" PRIMARY KEY ("organization_id", "item_kind", "item_id"),
  CONSTRAINT "library_usage_items_kind_check" CHECK ("item_kind" IN ('skill', 'template', 'playbook', 'style_set')),
  CONSTRAINT "library_usage_items_item_check" CHECK (COALESCE(CASE "item_kind"
        WHEN 'skill' THEN "skill_id" = "item_id" AND num_nonnulls("template_id", "playbook_id", "style_set_id") = 0
        WHEN 'template' THEN "template_id" = "item_id" AND num_nonnulls("skill_id", "playbook_id", "style_set_id") = 0
        WHEN 'playbook' THEN "playbook_id" = "item_id" AND num_nonnulls("skill_id", "template_id", "style_set_id") = 0
        WHEN 'style_set' THEN num_nonnulls("skill_id", "template_id", "playbook_id") = 0 AND ("style_set_id" = "item_id" OR ("style_set_id" IS NULL AND "item_id" = '00000000-0000-0000-0000-000000000000'::uuid))
      END, false)),
  CONSTRAINT "library_usage_items_counts_check" CHECK ("uses_90d" >= 0 AND "people_90d" >= 0 AND "people_90d" <= "uses_90d"),
  CONSTRAINT "library_usage_items_weekly_uses_check" CHECK (cardinality("weekly_uses") = 13)
);--> statement-breakpoint
ALTER TABLE "library_usage_items" ADD CONSTRAINT "library_usage_items_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "library_usage_items" ADD CONSTRAINT "library_usage_items_skill_id_agent_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "agent_skills"("id") ON DELETE CASCADE;--> statement-breakpoint
-- A template or playbook is counted in its own organization only: the keys
-- carry the organization, which row security does not apply to.
ALTER TABLE "library_usage_items" ADD CONSTRAINT "library_usage_items_template_fk" FOREIGN KEY ("template_id", "organization_id") REFERENCES "templates"("id", "organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "library_usage_items" ADD CONSTRAINT "library_usage_items_playbook_fk" FOREIGN KEY ("playbook_id", "organization_id") REFERENCES "playbook_definitions"("id", "organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "library_usage_items" ADD CONSTRAINT "library_usage_items_style_set_id_style_sets_id_fk" FOREIGN KEY ("style_set_id") REFERENCES "style_sets"("id") ON DELETE CASCADE;--> statement-breakpoint
-- The recount's queue: only rows waiting for one.
CREATE INDEX "library_usage_items_refresh_due_idx" ON "library_usage_items" USING btree ("refresh_due_at") WHERE "refresh_due_at" IS NOT NULL;--> statement-breakpoint
-- A library page ordered by use within one organization and kind.
CREATE INDEX "library_usage_items_org_kind_uses_idx" ON "library_usage_items" USING btree ("organization_id", "item_kind", "uses_90d" DESC, "item_id");--> statement-breakpoint
-- Deleting an item finds its row through these.
CREATE INDEX "library_usage_items_skill_idx" ON "library_usage_items" USING btree ("skill_id") WHERE "skill_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "library_usage_items_template_idx" ON "library_usage_items" USING btree ("template_id") WHERE "template_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "library_usage_items_playbook_idx" ON "library_usage_items" USING btree ("playbook_id") WHERE "playbook_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "library_usage_items_style_set_idx" ON "library_usage_items" USING btree ("style_set_id") WHERE "style_set_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "library_usage_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_usage_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "library_usage_items_owner" ON "library_usage_items" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.library_usage_items'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.library_usage_items'::regclass));--> statement-breakpoint
CREATE POLICY "library_usage_items_organization_select" ON "library_usage_items" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "library_usage_items_organization_insert" ON "library_usage_items" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "library_usage_items_organization_update" ON "library_usage_items" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id = (SELECT current_setting('app.organization_id', true))) WITH CHECK (organization_id = (SELECT current_setting('app.organization_id', true)));--> statement-breakpoint
CREATE POLICY "library_usage_items_no_stella_delete" ON "library_usage_items" AS RESTRICTIVE FOR DELETE TO "stella" USING (false);--> statement-breakpoint
-- The request role reads the counts and may only mark an item for recounting:
-- it inserts an item's identity and moves its due time, never a count.
REVOKE ALL PRIVILEGES ON TABLE "library_usage_items" FROM stella;--> statement-breakpoint
GRANT SELECT, INSERT ("organization_id", "item_kind", "item_id", "skill_id", "template_id", "playbook_id", "style_set_id", "refresh_due_at"), UPDATE ("refresh_due_at") ON TABLE "library_usage_items" TO stella;--> statement-breakpoint

CREATE TABLE "library_usage_events" (
  "organization_id" varchar(128) NOT NULL,
  "item_kind" text NOT NULL,
  "item_id" uuid NOT NULL,
  "operation_key" varchar(200) NOT NULL,
  "user_id" text NOT NULL,
  "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "library_usage_events_pkey" PRIMARY KEY ("organization_id", "item_kind", "item_id", "operation_key"),
  CONSTRAINT "library_usage_events_operation_key_check" CHECK ("operation_key" ~ '^[a-z][a-z-]*:[^[:space:]]+$')
);--> statement-breakpoint
ALTER TABLE "library_usage_events" ADD CONSTRAINT "library_usage_events_item_fk" FOREIGN KEY ("organization_id", "item_kind", "item_id") REFERENCES "library_usage_items"("organization_id", "item_kind", "item_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "library_usage_events" ADD CONSTRAINT "library_usage_events_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
-- The recount reads one item's window with the people in it.
CREATE INDEX "library_usage_events_item_window_idx" ON "library_usage_events" USING btree ("organization_id", "item_kind", "item_id", "occurred_at", "user_id");--> statement-breakpoint
-- The expiry purge walks the oldest uses first.
CREATE INDEX "library_usage_events_occurred_at_idx" ON "library_usage_events" USING btree ("occurred_at");--> statement-breakpoint
-- Account erasure finds a person's uses.
CREATE INDEX "library_usage_events_user_idx" ON "library_usage_events" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "library_usage_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_usage_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "library_usage_events_owner" ON "library_usage_events" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.library_usage_events'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.library_usage_events'::regclass));--> statement-breakpoint
-- The request role appends its own uses in its own organization and reads none.
CREATE POLICY "library_usage_events_user_insert" ON "library_usage_events" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((user_id = (SELECT current_setting('app.user_id', true)) AND organization_id = (SELECT current_setting('app.organization_id', true))));--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE "library_usage_events" FROM stella;--> statement-breakpoint
GRANT INSERT ON TABLE "library_usage_events" TO stella;
