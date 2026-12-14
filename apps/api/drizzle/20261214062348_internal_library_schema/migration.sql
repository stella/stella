SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

CREATE TABLE "library_works" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"title" varchar(512) NOT NULL,
	"authors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"work_kind" text DEFAULT 'commentary' NOT NULL,
	"language" varchar(16),
	"jurisdiction" varchar(16),
	"primary_act_eli" varchar(512),
	"created_by" text NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_works_work_kind_check" CHECK ("work_kind" IN ('commentary', 'monograph', 'textbook', 'manual', 'other'))
);--> statement-breakpoint
ALTER TABLE "library_works" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_works" ADD CONSTRAINT "library_works_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_works" ADD CONSTRAINT "library_works_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_works" ADD CONSTRAINT "library_works_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_works_organization_id_idx" ON "library_works" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "library_works_org_id_uidx" ON "library_works" USING btree ("organization_id","id");--> statement-breakpoint
CREATE INDEX "library_works_org_updated_idx" ON "library_works" USING btree ("organization_id","updated_at","id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_works" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_works" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_works" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_works" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_works" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_editions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"work_id" uuid NOT NULL,
	"edition_label" varchar(128) NOT NULL,
	"publication_year" integer,
	"isbn" varchar(32),
	"primary_act_eli_override" varchar(512),
	"editorial_cutoff_date" date,
	"source_object_key" varchar(512) NOT NULL,
	"scan_state" text DEFAULT 'unscanned' NOT NULL,
	"source_sha256_hex" varchar(64) NOT NULL,
	"source_mime" varchar(128) NOT NULL,
	"source_filename" varchar(256) NOT NULL,
	"source_byte_size" integer NOT NULL,
	"active_revision_id" uuid,
	"created_by" text NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_editions_scan_state_check" CHECK ("scan_state" IN ('scanned', 'unscanned')),
	CONSTRAINT "library_editions_source_key_org_check" CHECK (starts_with("source_object_key", "organization_id" || '/')),
	CONSTRAINT "library_editions_source_byte_size_positive_check" CHECK ("source_byte_size" > 0)
);--> statement-breakpoint
ALTER TABLE "library_editions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_editions" ADD CONSTRAINT "library_editions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_editions" ADD CONSTRAINT "library_editions_org_work_fk" FOREIGN KEY ("organization_id","work_id") REFERENCES "public"."library_works"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_editions" ADD CONSTRAINT "library_editions_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_editions" ADD CONSTRAINT "library_editions_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_editions_org_work_idx" ON "library_editions" USING btree ("organization_id","work_id");--> statement-breakpoint
CREATE UNIQUE INDEX "library_editions_org_id_uidx" ON "library_editions" USING btree ("organization_id","id");--> statement-breakpoint
CREATE INDEX "library_editions_org_sha_idx" ON "library_editions" USING btree ("organization_id","work_id","source_sha256_hex");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_editions" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_editions" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_editions" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_editions" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_editions" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"edition_id" uuid NOT NULL,
	"revision_number" integer NOT NULL,
	"processor_version" integer DEFAULT 1 NOT NULL,
	"extractor_version" integer,
	"parse_status" text DEFAULT 'queued' NOT NULL,
	"citation_status" text DEFAULT 'pending' NOT NULL,
	"completeness_manifest" jsonb,
	"toc" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error_code" varchar(64),
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_revisions_parse_status_check" CHECK ("parse_status" IN ('queued', 'processing', 'ready', 'incomplete', 'failed')),
	CONSTRAINT "library_revisions_citation_status_check" CHECK ("citation_status" IN ('pending', 'processing', 'ready', 'failed')),
	CONSTRAINT "library_revisions_revision_number_positive_check" CHECK ("revision_number" > 0)
);--> statement-breakpoint
ALTER TABLE "library_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_revisions" ADD CONSTRAINT "library_revisions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_revisions" ADD CONSTRAINT "library_revisions_org_edition_fk" FOREIGN KEY ("organization_id","edition_id") REFERENCES "public"."library_editions"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "library_revisions_org_edition_id_uidx" ON "library_revisions" USING btree ("organization_id","edition_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "library_revisions_edition_number_uidx" ON "library_revisions" USING btree ("edition_id","revision_number");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_revisions" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_revisions" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_revisions" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_revisions" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_revisions" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_ingestion_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"edition_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"last_error_code" varchar(64),
	"last_error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_ingestion_jobs_stage_check" CHECK ("stage" IN ('parse', 'citations')),
	CONSTRAINT "library_ingestion_jobs_status_check" CHECK ("status" IN ('queued', 'processing', 'completed', 'failed')),
	CONSTRAINT "library_ingestion_jobs_attempt_count_nonnegative_check" CHECK ("attempt_count" >= 0)
);--> statement-breakpoint
ALTER TABLE "library_ingestion_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_ingestion_jobs" ADD CONSTRAINT "library_ingestion_jobs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_ingestion_jobs" ADD CONSTRAINT "library_ingestion_jobs_org_revision_fk" FOREIGN KEY ("organization_id","edition_id","revision_id") REFERENCES "public"."library_revisions"("organization_id","edition_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "library_ingestion_jobs_revision_stage_uidx" ON "library_ingestion_jobs" USING btree ("revision_id","stage");--> statement-breakpoint
CREATE INDEX "library_ingestion_jobs_claim_idx" ON "library_ingestion_jobs" USING btree ("status","next_attempt_at","created_at");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_ingestion_jobs" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_ingestion_jobs" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_ingestion_jobs" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_ingestion_jobs" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_ingestion_jobs" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_sections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"edition_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"section_index" integer NOT NULL,
	"slug" varchar(256) NOT NULL,
	"title" varchar(512) NOT NULL,
	"heading_level" integer DEFAULT 1 NOT NULL,
	"parent_section_id" uuid,
	"blocks" jsonb NOT NULL,
	"notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"page_provenance" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plain_text" text NOT NULL,
	"search_vector" "tsvector",
	"scope_act_eli" varchar(512),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_sections_heading_level_check" CHECK ("heading_level" BETWEEN 1 AND 6),
	CONSTRAINT "library_sections_section_index_nonnegative_check" CHECK ("section_index" >= 0)
);--> statement-breakpoint
ALTER TABLE "library_sections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_sections" ADD CONSTRAINT "library_sections_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_sections" ADD CONSTRAINT "library_sections_org_revision_fk" FOREIGN KEY ("organization_id","edition_id","revision_id") REFERENCES "public"."library_revisions"("organization_id","edition_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "library_sections_org_edition_rev_id_uidx" ON "library_sections" USING btree ("organization_id","edition_id","revision_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "library_sections_revision_index_uidx" ON "library_sections" USING btree ("revision_id","section_index");--> statement-breakpoint
CREATE UNIQUE INDEX "library_sections_revision_slug_uidx" ON "library_sections" USING btree ("revision_id","slug");--> statement-breakpoint
CREATE INDEX "library_sections_search_vector_gin_idx" ON "library_sections" USING gin ("search_vector");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_sections" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_sections" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_sections" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_sections" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_sections" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_editorial_coverages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"edition_id" uuid NOT NULL,
	"section_slug" varchar(256) NOT NULL,
	"target_jurisdiction" varchar(16) NOT NULL,
	"target_eli" varchar(512) NOT NULL,
	"target_provision_anchor" varchar(256) NOT NULL,
	"coverage_source" text DEFAULT 'editorial_review' NOT NULL,
	"range_label" varchar(128),
	"reviewed_by" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_editorial_coverages_source_check" CHECK ("coverage_source" IN ('editorial_review'))
);--> statement-breakpoint
ALTER TABLE "library_editorial_coverages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_editorial_coverages" ADD CONSTRAINT "library_editorial_coverages_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_editorial_coverages" ADD CONSTRAINT "library_editorial_coverages_org_edition_fk" FOREIGN KEY ("organization_id","edition_id") REFERENCES "public"."library_editions"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_editorial_coverages" ADD CONSTRAINT "library_editorial_coverages_reviewed_by_user_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "library_editorial_coverages_edition_target_uidx" ON "library_editorial_coverages" USING btree ("edition_id","section_slug","target_jurisdiction","target_eli","target_provision_anchor");--> statement-breakpoint
CREATE INDEX "library_editorial_coverages_reverse_provision_idx" ON "library_editorial_coverages" USING btree ("organization_id","target_jurisdiction","target_eli",("target_provision_anchor" COLLATE "C"));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_editorial_coverages" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_editorial_coverages" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_editorial_coverages" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_editorial_coverages" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_editorial_coverages" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint

CREATE TABLE "library_citation_occurrences" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" varchar(128) NOT NULL,
	"edition_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"block_anchor_id" varchar(256) NOT NULL,
	"note_id" varchar(128),
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"raw_text" varchar(512) NOT NULL,
	"relation" text NOT NULL,
	"evidence" text NOT NULL,
	"resolution_status" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_jurisdiction" varchar(16),
	"target_eli" varchar(512),
	"target_provision_anchor" varchar(256),
	"target_decision_id" uuid,
	"target_reference_label" varchar(512),
	"act_context_basis" text DEFAULT 'none' NOT NULL,
	"temporal_basis" text DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_citation_occurrences_offsets_check" CHECK ("start_offset" >= 0 AND "end_offset" >= "start_offset"),
	CONSTRAINT "library_citation_occurrences_relation_check" CHECK ("relation" IN ('comments_on', 'cites', 'discusses')),
	CONSTRAINT "library_citation_occurrences_evidence_check" CHECK ("evidence" IN ('heading', 'prose', 'footnote')),
	CONSTRAINT "library_citation_occurrences_resolution_status_check" CHECK ("resolution_status" IN ('resolved', 'ambiguous', 'unresolved')),
	CONSTRAINT "library_citation_occurrences_target_kind_check" CHECK ("target_kind" IN ('statute_provision', 'case_law_decision')),
	CONSTRAINT "library_citation_occurrences_act_context_basis_check" CHECK ("act_context_basis" IN ('explicit', 'nearest_act', 'section_scope', 'edition_primary_act', 'none')),
	CONSTRAINT "library_citation_occurrences_temporal_basis_check" CHECK ("temporal_basis" IN ('explicit_version', 'editorial_cutoff', 'unknown'))
);--> statement-breakpoint
ALTER TABLE "library_citation_occurrences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "library_citation_occurrences" ADD CONSTRAINT "library_citation_occurrences_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_citation_occurrences" ADD CONSTRAINT "library_citation_occurrences_org_section_fk" FOREIGN KEY ("organization_id","edition_id","revision_id","section_id") REFERENCES "public"."library_sections"("organization_id","edition_id","revision_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_citation_occurrences_revision_section_idx" ON "library_citation_occurrences" USING btree ("revision_id","section_id");--> statement-breakpoint
CREATE INDEX "library_citation_occurrences_reverse_provision_idx" ON "library_citation_occurrences" USING btree ("organization_id","target_jurisdiction","target_eli",("target_provision_anchor" COLLATE "C")) WHERE "target_kind" = 'statute_provision' AND "target_eli" IS NOT NULL AND "target_provision_anchor" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "library_citation_occurrences_reverse_decision_idx" ON "library_citation_occurrences" USING btree ("organization_id","target_decision_id") WHERE "target_kind" = 'case_law_decision' AND "target_decision_id" IS NOT NULL;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_citation_occurrences" TO stella;--> statement-breakpoint
CREATE POLICY "organization_select" ON "library_citation_occurrences" AS PERMISSIVE FOR SELECT TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_insert" ON "library_citation_occurrences" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_update" ON "library_citation_occurrences" AS PERMISSIVE FOR UPDATE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));--> statement-breakpoint
CREATE POLICY "organization_delete" ON "library_citation_occurrences" AS PERMISSIVE FOR DELETE TO "stella" USING (organization_id =
  (SELECT current_setting(
    'app.organization_id', true
  )));
