SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "library_editions" ADD COLUMN "publisher" varchar(160);
--> statement-breakpoint
ALTER TABLE "library_sections" ADD COLUMN "source_file_id" uuid;
--> statement-breakpoint
ALTER TABLE "library_sections" ADD COLUMN "logical_part_id" varchar(64);
--> statement-breakpoint
CREATE TABLE "library_source_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"object_key" varchar(512) NOT NULL,
	"scan_state" text DEFAULT 'scanned' NOT NULL,
	"sha256_hex" varchar(64) NOT NULL,
	"mime" varchar(128) NOT NULL,
	"filename" varchar(256) NOT NULL,
	"byte_size" integer NOT NULL,
	"derived_metadata" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_source_files_scan_state_check" CHECK ("library_source_files"."scan_state" IN ('scanned', 'quarantined')),
	CONSTRAINT "library_source_files_object_key_org_check" CHECK (starts_with("library_source_files"."object_key", "library_source_files"."organization_id" || '/')),
	CONSTRAINT "library_source_files_byte_size_positive_check" CHECK ("library_source_files"."byte_size" > 0)
);
--> statement-breakpoint
ALTER TABLE "library_source_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "library_revision_parts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"edition_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"source_file_id" uuid NOT NULL,
	"logical_part_id" varchar(64) NOT NULL,
	"ordinal" integer NOT NULL,
	"part_label" varchar(256) NOT NULL,
	"volume_label" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_revision_parts_ordinal_nonnegative_check" CHECK ("library_revision_parts"."ordinal" >= 0)
);
--> statement-breakpoint
ALTER TABLE "library_revision_parts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "library_source_files" ADD CONSTRAINT "library_source_files_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_source_files" ADD CONSTRAINT "library_source_files_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_revision_parts" ADD CONSTRAINT "library_revision_parts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "library_revision_parts" ADD CONSTRAINT "library_revision_parts_org_revision_fk" FOREIGN KEY ("organization_id","edition_id","revision_id") REFERENCES "public"."library_revisions"("organization_id","edition_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "library_source_files_org_id_uidx" ON "library_source_files" USING btree ("organization_id","id");
--> statement-breakpoint
ALTER TABLE "library_revision_parts" ADD CONSTRAINT "library_revision_parts_org_source_file_fk" FOREIGN KEY ("organization_id","source_file_id") REFERENCES "public"."library_source_files"("organization_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "library_source_files_org_sha_idx" ON "library_source_files" USING btree ("organization_id","sha256_hex");
--> statement-breakpoint
CREATE UNIQUE INDEX "library_revision_parts_revision_ordinal_uidx" ON "library_revision_parts" USING btree ("revision_id","ordinal");
--> statement-breakpoint
CREATE UNIQUE INDEX "library_revision_parts_revision_logical_part_uidx" ON "library_revision_parts" USING btree ("revision_id","logical_part_id");
--> statement-breakpoint
CREATE INDEX "library_revision_parts_org_source_file_idx" ON "library_revision_parts" USING btree ("organization_id","source_file_id");
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_source_files" TO stella;
--> statement-breakpoint
CREATE POLICY "org_select" ON "library_source_files" AS PERMISSIVE FOR SELECT TO "stella" USING ("library_source_files"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_insert" ON "library_source_files" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ("library_source_files"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_update" ON "library_source_files" AS PERMISSIVE FOR UPDATE TO "stella" USING ("library_source_files"."organization_id" = current_setting('app.current_organization_id', true)) WITH CHECK ("library_source_files"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_delete" ON "library_source_files" AS PERMISSIVE FOR DELETE TO "stella" USING ("library_source_files"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "library_revision_parts" TO stella;
--> statement-breakpoint
CREATE POLICY "org_select" ON "library_revision_parts" AS PERMISSIVE FOR SELECT TO "stella" USING ("library_revision_parts"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_insert" ON "library_revision_parts" AS PERMISSIVE FOR INSERT TO "stella" WITH CHECK ("library_revision_parts"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_update" ON "library_revision_parts" AS PERMISSIVE FOR UPDATE TO "stella" USING ("library_revision_parts"."organization_id" = current_setting('app.current_organization_id', true)) WITH CHECK ("library_revision_parts"."organization_id" = current_setting('app.current_organization_id', true));
--> statement-breakpoint
CREATE POLICY "org_delete" ON "library_revision_parts" AS PERMISSIVE FOR DELETE TO "stella" USING ("library_revision_parts"."organization_id" = current_setting('app.current_organization_id', true));
