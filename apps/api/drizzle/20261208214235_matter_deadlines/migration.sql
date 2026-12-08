SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Statutory deadlines on a matter: the period the deadline engine counted,
-- the provision that sets it and where it came from (a quoted document
-- passage or a member's instruction). A row is a proposal until a member
-- confirms it, which files the matter's deadline task. The table is new, so
-- its constraints and foreign keys are checked against no rows.
CREATE TABLE "matter_deadlines" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"label" varchar(500) NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"jurisdiction" varchar(2) NOT NULL,
	"trigger_date" date NOT NULL,
	"period_amount" integer NOT NULL,
	"period_unit" text NOT NULL,
	"nominal_end_date" date NOT NULL,
	"computed_date" date NOT NULL,
	"shifts" jsonb NOT NULL,
	"rule_source" text NOT NULL,
	"holiday_coverage" text NOT NULL,
	"provision_statute_id" varchar(512),
	"provision_id" varchar(512),
	"provision_applied_version" date,
	"provision_jurisdiction" varchar(3),
	"source_type" text NOT NULL,
	"source_entity_id" uuid,
	"source_entity_version_id" uuid,
	"source_quote" text,
	"source_quote_start" integer,
	"source_quote_end" integer,
	"source_instruction" text,
	"proposed_by_user_id" text,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"task_entity_id" uuid,
	CONSTRAINT "matter_deadlines_status_check" CHECK ("status" IN ('proposed', 'confirmed', 'dismissed')),
	CONSTRAINT "matter_deadlines_jurisdiction_check" CHECK ("jurisdiction" IN ('CZ', 'SK')),
	CONSTRAINT "matter_deadlines_period_check" CHECK ("period_amount" > 0 AND "period_unit" IN ('day', 'week', 'month', 'year')),
	CONSTRAINT "matter_deadlines_dates_check" CHECK ("nominal_end_date" >= "trigger_date" AND "computed_date" >= "nominal_end_date"),
	CONSTRAINT "matter_deadlines_holiday_coverage_check" CHECK ("holiday_coverage" IN ('verified', 'upstream')),
	CONSTRAINT "matter_deadlines_provision_check" CHECK (num_nonnulls("provision_statute_id", "provision_id", "provision_applied_version", "provision_jurisdiction") IN (0, 4)),
	CONSTRAINT "matter_deadlines_source_check" CHECK (("source_type" = 'document_excerpt'
        AND "source_quote" IS NOT NULL
        AND "source_quote_start" IS NOT NULL
        AND "source_quote_end" IS NOT NULL
        AND "source_quote_start" >= 0
        AND "source_quote_end" > "source_quote_start"
        AND "source_instruction" IS NULL)
      OR ("source_type" = 'lawyer_instruction'
        AND "source_instruction" IS NOT NULL
        AND num_nonnulls("source_entity_id", "source_entity_version_id", "source_quote", "source_quote_start", "source_quote_end") = 0)),
	CONSTRAINT "matter_deadlines_decision_check" CHECK (("status" = 'proposed' AND "decided_at" IS NULL AND "decided_by_user_id" IS NULL AND "task_entity_id" IS NULL)
      OR ("status" = 'confirmed' AND "decided_at" IS NOT NULL AND "task_entity_id" IS NOT NULL)
      OR ("status" = 'dismissed' AND "decided_at" IS NOT NULL AND "task_entity_id" IS NULL))
);

--> statement-breakpoint
ALTER TABLE "matter_deadlines" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "matter_deadlines_ws_computed_id_idx" ON "matter_deadlines" ("workspace_id","computed_date","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "matter_deadlines_task_entity_uidx" ON "matter_deadlines" ("task_entity_id") WHERE "task_entity_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "matter_deadlines_source_entity_idx" ON "matter_deadlines" ("source_entity_id") WHERE "source_entity_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "matter_deadlines_source_version_idx" ON "matter_deadlines" ("source_entity_version_id") WHERE "source_entity_version_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "matter_deadlines_proposed_by_idx" ON "matter_deadlines" ("proposed_by_user_id") WHERE "proposed_by_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "matter_deadlines_decided_by_idx" ON "matter_deadlines" ("decided_by_user_id") WHERE "decided_by_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_source_entity_id_entities_id_fkey" FOREIGN KEY ("source_entity_id") REFERENCES "entities"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_proposed_by_user_id_user_id_fkey" FOREIGN KEY ("proposed_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_decided_by_user_id_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_task_entity_id_entities_id_fkey" FOREIGN KEY ("task_entity_id") REFERENCES "entities"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_source_entity_workspace_fk" FOREIGN KEY ("source_entity_id","workspace_id") REFERENCES "entities"("id","workspace_id");
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_source_version_fk" FOREIGN KEY ("source_entity_version_id") REFERENCES "entity_versions"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "matter_deadlines" ADD CONSTRAINT "matter_deadlines_task_entity_workspace_fk" FOREIGN KEY ("task_entity_id","workspace_id") REFERENCES "entities"("id","workspace_id");
--> statement-breakpoint
CREATE POLICY "workspace_select" ON "matter_deadlines" AS PERMISSIVE FOR SELECT TO "stella" USING (CASE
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
--> statement-breakpoint
CREATE POLICY "workspace_insert" ON "matter_deadlines" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (CASE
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
--> statement-breakpoint
CREATE POLICY "workspace_update" ON "matter_deadlines" AS PERMISSIVE FOR UPDATE TO "stella" USING (CASE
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
--> statement-breakpoint
CREATE POLICY "workspace_delete" ON "matter_deadlines" AS PERMISSIVE FOR DELETE TO "stella" USING (CASE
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

--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "matter_deadlines" TO "stella";
