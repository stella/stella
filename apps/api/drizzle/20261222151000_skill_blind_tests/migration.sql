SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "skill_blind_tests" (
  "id" uuid PRIMARY KEY NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "user_id" text NOT NULL,
  "workspace_id" uuid NOT NULL,
  "skill_id" uuid,
  "skill_content_hash" varchar(64) NOT NULL,
  "status" varchar(24) NOT NULL,
  "error_code" varchar(32),
  "contaminations" text[] DEFAULT '{}'::text[] NOT NULL,
  "document_count" integer NOT NULL,
  "prompt_version" integer NOT NULL,
  "model_ref" text,
  "confirmed_units" integer NOT NULL,
  "run_token" uuid,
  "reserved_tokens" integer DEFAULT 0 NOT NULL,
  "packet_ciphertext" bytea NOT NULL,
  "packet_iv" bytea NOT NULL,
  "outcome_ciphertext" bytea NOT NULL,
  "outcome_iv" bytea NOT NULL,
  "points_ciphertext" bytea,
  "points_iv" bytea,
  "points_confirmed_at" timestamp with time zone,
  "skill_answer_ciphertext" bytea,
  "skill_answer_iv" bytea,
  "plain_answer_ciphertext" bytea,
  "plain_answer_iv" bytea,
  "comparison_ciphertext" bytea,
  "comparison_iv" bytea,
  "decisions" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "skill_blind_tests_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE cascade,
  CONSTRAINT "skill_blind_tests_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE cascade,
  CONSTRAINT "skill_blind_tests_skill_id_agent_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "agent_skills"("id") ON DELETE set null,
  CONSTRAINT "skill_blind_tests_workspace_organization_fk" FOREIGN KEY ("workspace_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE cascade,
  CONSTRAINT "skill_blind_tests_status_check" CHECK ("status" IN ('queued', 'running', 'awaiting_points', 'completed', 'failed', 'stopped')),
  CONSTRAINT "skill_blind_tests_error_code_check" CHECK ("error_code" IN ('not_matter_member', 'legal_hold', 'matter_deleting', 'skill_unavailable', 'skill_bound_elsewhere', 'skill_changed', 'ai_unavailable', 'token_limit', 'no_points', 'answer_failed', 'enqueue_failed', 'internal')),
  CONSTRAINT "skill_blind_tests_steps_check" CHECK (num_nulls("points_ciphertext", "points_iv") <> 1 AND num_nulls("skill_answer_ciphertext", "skill_answer_iv") <> 1 AND num_nulls("plain_answer_ciphertext", "plain_answer_iv") <> 1 AND num_nulls("comparison_ciphertext", "comparison_iv") <> 1),
  CONSTRAINT "skill_blind_tests_points_first_check" CHECK ("points_confirmed_at" IS NOT NULL OR num_nonnulls("skill_answer_ciphertext", "plain_answer_ciphertext", "comparison_ciphertext") = 0),
  CONSTRAINT "skill_blind_tests_state_fields_check" CHECK (("status" = 'queued' AND "error_code" IS NULL AND "finished_at" IS NULL) OR ("status" = 'running' AND "started_at" IS NOT NULL AND "error_code" IS NULL AND "finished_at" IS NULL) OR ("status" = 'awaiting_points' AND "started_at" IS NOT NULL AND "points_ciphertext" IS NOT NULL AND "error_code" IS NULL AND "finished_at" IS NULL AND "points_confirmed_at" IS NULL) OR ("status" = 'completed' AND "finished_at" IS NOT NULL AND "points_ciphertext" IS NOT NULL AND "points_confirmed_at" IS NOT NULL AND "skill_answer_ciphertext" IS NOT NULL AND "plain_answer_ciphertext" IS NOT NULL AND "comparison_ciphertext" IS NOT NULL AND "error_code" IS NULL) OR ("status" = 'failed' AND "error_code" IS NOT NULL AND "finished_at" IS NOT NULL) OR ("status" = 'stopped' AND "finished_at" IS NOT NULL AND "error_code" IS NULL) OR ("status" NOT IN ('queued', 'running', 'awaiting_points', 'completed', 'failed', 'stopped')))
);--> statement-breakpoint
CREATE UNIQUE INDEX "skill_blind_tests_active_uidx" ON "skill_blind_tests" ("organization_id") WHERE status IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "skill_blind_tests_active_created_idx" ON "skill_blind_tests" ("created_at", "id") WHERE status IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "skill_blind_tests_skill_idx" ON "skill_blind_tests" ("skill_id", "user_id", "id") WHERE skill_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "skill_blind_tests_skill_deleted_idx" ON "skill_blind_tests" ("id") WHERE skill_id IS NULL;--> statement-breakpoint
CREATE INDEX "skill_blind_tests_org_user_idx" ON "skill_blind_tests" ("organization_id", "user_id", "id");--> statement-breakpoint
CREATE INDEX "skill_blind_tests_user_idx" ON "skill_blind_tests" ("user_id");--> statement-breakpoint
CREATE INDEX "skill_blind_tests_workspace_idx" ON "skill_blind_tests" ("workspace_id", "organization_id");--> statement-breakpoint
CREATE INDEX "skill_blind_tests_expires_idx" ON "skill_blind_tests" ("expires_at", "id");--> statement-breakpoint
ALTER TABLE "skill_blind_tests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "skill_blind_tests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "skill_blind_tests" TO stella;--> statement-breakpoint
CREATE POLICY "skill_blind_test_owner" ON "skill_blind_tests" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_blind_tests'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_blind_tests'::regclass));--> statement-breakpoint
CREATE POLICY "skill_blind_test_select" ON "skill_blind_tests" AS PERMISSIVE FOR SELECT TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)) AND CASE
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
END));--> statement-breakpoint
CREATE POLICY "skill_blind_test_insert" ON "skill_blind_tests" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
  organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)) AND CASE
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
END
  AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_blind_tests.skill_id
      AND s.organization_id = skill_blind_tests.organization_id
  )
));--> statement-breakpoint
CREATE POLICY "skill_blind_test_update" ON "skill_blind_tests" AS PERMISSIVE FOR UPDATE TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)) AND CASE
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
END)) WITH CHECK ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)) AND CASE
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
END));--> statement-breakpoint
CREATE POLICY "skill_blind_test_delete" ON "skill_blind_tests" AS PERMISSIVE FOR DELETE TO "stella" USING ((organization_id = (SELECT current_setting('app.organization_id', true)) AND user_id = (SELECT current_setting('app.user_id', true)) AND CASE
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
END));
