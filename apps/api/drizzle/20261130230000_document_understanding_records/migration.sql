SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- What stella knows about one file of one entity version, in layers
-- (structure, description, facts), each with its own builder version and
-- its content encrypted with the organization's content key.
-- Cascades with the entity version, field and workspace.
CREATE TABLE "document_understanding_records" (
	"entity_feature_gate" text DEFAULT 'pending' NOT NULL,
	"entity_feature_workspace_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"id" uuid PRIMARY KEY,
	"organization_id" varchar(128) NOT NULL,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"entity_version_id" uuid NOT NULL,
	"field_id" uuid NOT NULL,
	"source_file_id" uuid NOT NULL,
	"source_sha256_hex" varchar(64) NOT NULL,
	"structure_version" smallint,
	"structure_source" text,
	"structure_ciphertext" bytea,
	"structure_iv" bytea,
	"structure_built_at" timestamp with time zone,
	"description_version" smallint,
	"description_ciphertext" bytea,
	"description_iv" bytea,
	"description_built_at" timestamp with time zone,
	"facts_version" smallint,
	"facts_ciphertext" bytea,
	"facts_iv" bytea,
	"facts_built_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_understanding_records_source_sha256_hex_check" CHECK ("source_sha256_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "document_understanding_records_structure_source_values_check" CHECK ("structure_source" IS NULL OR "structure_source" IN ('native', 'ocr', 'none')),
	CONSTRAINT "document_understanding_records_structure_together_check" CHECK (("structure_ciphertext" IS NULL) = ("structure_iv" IS NULL)
        AND ("structure_ciphertext" IS NULL) = ("structure_version" IS NULL)
        AND ("structure_ciphertext" IS NULL) = ("structure_source" IS NULL)
        AND ("structure_ciphertext" IS NULL) = ("structure_built_at" IS NULL)
        AND ("structure_version" IS NULL OR "structure_version" > 0)),
	CONSTRAINT "document_understanding_records_description_together_check" CHECK (("description_ciphertext" IS NULL) = ("description_iv" IS NULL)
        AND ("description_ciphertext" IS NULL) = ("description_version" IS NULL)
        AND ("description_ciphertext" IS NULL) = ("description_built_at" IS NULL)
        AND ("description_version" IS NULL OR "description_version" > 0)),
	CONSTRAINT "document_understanding_records_facts_together_check" CHECK (("facts_ciphertext" IS NULL) = ("facts_iv" IS NULL)
        AND ("facts_ciphertext" IS NULL) = ("facts_version" IS NULL)
        AND ("facts_ciphertext" IS NULL) = ("facts_built_at" IS NULL)
        AND ("facts_version" IS NULL OR "facts_version" > 0))
);--> statement-breakpoint
ALTER TABLE "document_understanding_records" ADD CONSTRAINT "document_understanding_records_organization_fk" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_understanding_records" ADD CONSTRAINT "document_understanding_records_version_entity_workspace_fk" FOREIGN KEY ("entity_version_id","entity_id","workspace_id") REFERENCES "entity_versions"("id","entity_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_understanding_records" ADD CONSTRAINT "document_understanding_records_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_understanding_records" ADD CONSTRAINT "document_understanding_records_field_workspace_fk" FOREIGN KEY ("field_id","workspace_id") REFERENCES "fields"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_understanding_records" ADD CONSTRAINT "document_understanding_records_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "document_understanding_records_source_uidx" ON "document_understanding_records" ("organization_id","entity_version_id","field_id");--> statement-breakpoint
CREATE INDEX "document_understanding_records_workspace_version_idx" ON "document_understanding_records" ("workspace_id","entity_version_id");--> statement-breakpoint
CREATE INDEX "document_understanding_records_entity_workspace_idx" ON "document_understanding_records" ("entity_id","workspace_id");--> statement-breakpoint
CREATE INDEX "document_understanding_records_field_workspace_idx" ON "document_understanding_records" ("field_id","workspace_id");--> statement-breakpoint
ALTER TABLE "document_understanding_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "document_understanding_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "document_understanding_records" TO stella;--> statement-breakpoint
CREATE POLICY "document_understanding_records_owner" ON "document_understanding_records" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_understanding_records'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_understanding_records'::regclass));--> statement-breakpoint
CREATE POLICY "document_understanding_records_workspace_select" ON "document_understanding_records" AS PERMISSIVE FOR SELECT TO "stella" USING ((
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
CREATE POLICY "document_understanding_records_workspace_insert" ON "document_understanding_records" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ((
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
CREATE POLICY "document_understanding_records_workspace_update" ON "document_understanding_records" AS PERMISSIVE FOR UPDATE TO "stella" USING ((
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
CREATE POLICY "document_understanding_records_workspace_delete" ON "document_understanding_records" AS PERMISSIVE FOR DELETE TO "stella" USING ((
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
