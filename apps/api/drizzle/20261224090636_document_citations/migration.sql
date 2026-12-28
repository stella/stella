SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "document_citations" (
  "entity_feature_gate" text DEFAULT 'pending' NOT NULL,
  "organization_id" varchar(128) NOT NULL,
  "workspace_id" uuid NOT NULL,
  "entity_id" uuid NOT NULL,
  "entity_version_id" uuid NOT NULL,
  "extracted_at" timestamp with time zone NOT NULL,
  "ordinal" integer NOT NULL,
  "start_offset" integer NOT NULL,
  "end_offset" integer NOT NULL,
  "raw_text" text NOT NULL,
  "page" integer,
  "jurisdiction" text,
  "kind" text NOT NULL,
  "decision_identifier" jsonb,
  "provision_reference" jsonb,
  "eli" text,
  "anchor" text,
  "resolution" text NOT NULL,
  "decision_id" uuid,
  "legislation_document_id" uuid,
  CONSTRAINT "document_citations_pk" PRIMARY KEY ("entity_version_id","ordinal"),
  CONSTRAINT "document_citations_location_check" CHECK ("ordinal" >= 0 AND "start_offset" >= 0 AND "end_offset" > "start_offset" AND "raw_text" <> '' AND char_length("raw_text") <= 500 AND ("page" IS NULL OR "page" > 0)),
  CONSTRAINT "document_citations_reference_check" CHECK ((
    "kind" = 'decision' AND "decision_identifier" IS NOT NULL AND jsonb_typeof("decision_identifier") = 'object'
    AND "provision_reference" IS NULL AND "eli" IS NULL AND "anchor" IS NULL
  ) OR (
    "kind" = 'provision' AND "decision_identifier" IS NULL
    AND "provision_reference" IS NOT NULL AND jsonb_typeof("provision_reference") = 'object'
    AND (
      ("eli" IS NOT NULL AND "eli" <> '' AND "anchor" IS NOT NULL AND "anchor" <> '')
      OR ("resolution" = 'ambiguous' AND "eli" IS NULL AND "anchor" IS NULL)
    )
  )),
  CONSTRAINT "document_citations_resolution_check" CHECK ((
    "resolution" IN ('unresolved', 'ambiguous', 'not_checked') AND "decision_id" IS NULL AND "legislation_document_id" IS NULL
  ) OR (
    "resolution" = 'resolved' AND
    (("kind" = 'decision') = ("decision_id" IS NOT NULL)) AND
    (("kind" = 'provision') = ("legislation_document_id" IS NOT NULL))
  ))
);--> statement-breakpoint
ALTER TABLE "extracted_content" ADD COLUMN "citations_outcome" text DEFAULT 'not_indexed' NOT NULL;--> statement-breakpoint
ALTER TABLE "extracted_content" ADD COLUMN "citations_basis" text;--> statement-breakpoint
ALTER TABLE "document_citations" ADD CONSTRAINT "document_citations_workspace_organization_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "workspaces"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_citations" ADD CONSTRAINT "document_citations_entity_workspace_fk" FOREIGN KEY ("entity_id","workspace_id") REFERENCES "entities"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_citations" ADD CONSTRAINT "document_citations_version_entity_workspace_fk" FOREIGN KEY ("entity_version_id","entity_id","workspace_id") REFERENCES "entity_versions"("id","entity_id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "document_citations_workspace_entity_idx" ON "document_citations" ("workspace_id","entity_id","extracted_at","ordinal");--> statement-breakpoint
CREATE INDEX "document_citations_workspace_decision_idx" ON "document_citations" ("workspace_id","decision_id") WHERE "decision_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_citations_workspace_legislation_idx" ON "document_citations" ("workspace_id","legislation_document_id") WHERE "legislation_document_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "document_citations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "document_citations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT ON TABLE "document_citations" TO stella;--> statement-breakpoint
CREATE POLICY "document_citations_owner" ON "document_citations" AS PERMISSIVE FOR ALL TO public USING (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_citations'::regclass)) WITH CHECK (current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_citations'::regclass));--> statement-breakpoint
CREATE POLICY "document_citations_workspace_select" ON "document_citations" AS PERMISSIVE FOR SELECT TO stella USING ((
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
CREATE POLICY "document_citations_no_insert" ON "document_citations" AS RESTRICTIVE FOR INSERT TO stella WITH CHECK (false);--> statement-breakpoint
CREATE POLICY "document_citations_no_update" ON "document_citations" AS RESTRICTIVE FOR UPDATE TO stella USING (false);--> statement-breakpoint
CREATE POLICY "document_citations_no_delete" ON "document_citations" AS RESTRICTIVE FOR DELETE TO stella USING (false);
