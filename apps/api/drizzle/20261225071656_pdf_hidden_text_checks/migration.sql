SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- What reading a PDF version found of text its pages do not show. The row
-- goes with the entity version, so deleting a document deletes it.
CREATE TABLE "pdf_hidden_text_checks" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_version_id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"source_sha256_hex" varchar(64) NOT NULL,
	"outcome" text NOT NULL,
	"not_checked_reason" text,
	"hidden_page_count" integer NOT NULL,
	"findings_ciphertext" bytea,
	"findings_iv" bytea,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pdf_hidden_text_checks_source_hash_check" CHECK ("source_sha256_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "pdf_hidden_text_checks_state_check" CHECK ((
        "outcome" = 'found'
        AND "hidden_page_count" > 0
        AND "findings_ciphertext" IS NOT NULL
        AND "findings_iv" IS NOT NULL
        AND "not_checked_reason" IS NULL
      ) OR (
        "outcome" = 'none_found'
        AND "hidden_page_count" = 0
        AND "findings_ciphertext" IS NULL
        AND "findings_iv" IS NULL
        AND "not_checked_reason" IS NULL
      ) OR (
        "outcome" = 'not_checked'
        AND "hidden_page_count" = 0
        AND "findings_ciphertext" IS NULL
        AND "findings_iv" IS NULL
        AND "not_checked_reason" IS NOT NULL
        AND "not_checked_reason" IN ('encrypted','too_complex','unreadable','unfinished')
      ))
);--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ADD CONSTRAINT "pdf_hidden_text_checks_version_entity_workspace_fk" FOREIGN KEY ("entity_version_id","entity_id","workspace_id") REFERENCES "entity_versions"("id","entity_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ADD CONSTRAINT "pdf_hidden_text_checks_organization_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ADD CONSTRAINT "pdf_hidden_text_checks_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ADD CONSTRAINT "pdf_hidden_text_checks_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ADD CONSTRAINT "pdf_hidden_text_checks_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "pdf_hidden_text_checks_entity_workspace_idx" ON "pdf_hidden_text_checks" ("entity_id","workspace_id");--> statement-breakpoint
CREATE INDEX "pdf_hidden_text_checks_workspace_organization_outcome_idx" ON "pdf_hidden_text_checks" ("workspace_id","organization_id","outcome");--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pdf_hidden_text_checks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "pdf_hidden_text_checks" TO stella;--> statement-breakpoint
CREATE POLICY "pdf_hidden_text_checks_owner" ON "pdf_hidden_text_checks" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.pdf_hidden_text_checks'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.pdf_hidden_text_checks'::regclass));--> statement-breakpoint
CREATE POLICY "pdf_hidden_text_checks_workspace_select" ON "pdf_hidden_text_checks" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
));--> statement-breakpoint
CREATE POLICY "pdf_hidden_text_checks_workspace_insert" ON "pdf_hidden_text_checks" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
));--> statement-breakpoint
CREATE POLICY "pdf_hidden_text_checks_workspace_update" ON "pdf_hidden_text_checks" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
));--> statement-breakpoint
CREATE POLICY "pdf_hidden_text_checks_workspace_delete" ON "pdf_hidden_text_checks" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
));
